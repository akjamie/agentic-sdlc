import fs from 'node:fs';
import path from 'node:path';
import { HARD_RULES, isTestOrDocFile, isChangeMetadataFile } from '../rules/builtin.js';
import { getGraphTopologyMetrics } from '../../lib/graphify.js';
import { analyzeFileSemantics, batchAnalyzeFileSemantics } from '../semantics.js';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isHubExplicitlyNamedInReq(hubFile, reqLower) {
  if (!reqLower) return false;
  const hub = String(hubFile).replace(/\\/g, '/').toLowerCase();
  const base = path.basename(hub);
  // Leading: not glued to an identifier char (blocks "myfs.js"), but "/" or "./" prefixes are fine
  // so partial paths ("server/src/auth.ts") match. Trailing: not followed by identifier char or ".ext"
  // so sentence-ending periods ("update auth.ts.") still count as an explicit mention (fail-safe).
  const wrap = (token) => new RegExp(`(?<![a-z0-9_-])${escapeRegExp(token)}(?![a-z0-9_-])(?!\\.[a-z0-9])`, 'i');
  return wrap(hub).test(reqLower) || wrap(base).test(reqLower);
}

export function evaluateV3Topology({ requirement = '', changedFiles = [], repoRoot = null, changeId = null, baseRef = null, fileSemantics = null, isPureDocIntent = false } = {}) {
  const req = String(requirement || '').toLowerCase();
  const evidence = [];
  const unresolved = [];
  let level = 'L1';
  let confidence = 'high';
  let mandatory_human_review = false;
  let no_signal = true;

  const semanticsMap = fileSemantics || batchAnalyzeFileSemantics(changedFiles, { repoRoot, baseRef });

  // 1. Check Hard Rules for Topology / Contracts / Infra
  const topoRules = HARD_RULES.filter((r) =>
    ['HARD_API_CONTRACT', 'HARD_DB_MIGRATION', 'HARD_SUPPLY_CHAIN'].includes(r.id)
  );

  const API_CONTENT_PATTERNS = [
    /@(RestController|Controller|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\b/,
    /@(app|router)\.(get|post|put|delete|patch)\b/,
    /\b(APIRouter|gin\.Default|router\.HandleFunc)\b/
  ];

  for (const rule of topoRules) {
    const hits = changedFiles.filter((f) => {
      if (isTestOrDocFile(f)) return false;
      const norm = f.replace(/\\/g, '/');
      if (rule.patterns.some((p) => p.test(norm))) return true;

      // Content-based heuristic for API handlers in source files (symmetric head/baseRef inspection)
      if (rule.id === 'HARD_API_CONTRACT' && repoRoot && /\.(java|kt|py|go|ts|js)$/i.test(norm)) {
        try {
          const cached = semanticsMap.get(f);
          const contentToCheck = cached ? (cached.headContent || cached.oldContent) : null;
          if (contentToCheck && API_CONTENT_PATTERNS.some((p) => p.test(contentToCheck))) return true;
          if (!cached) {
            const fullPath = path.isAbsolute(f) ? f : path.join(repoRoot, f);
            if (fs.existsSync(fullPath)) {
              const content = fs.readFileSync(fullPath, 'utf8');
              if (API_CONTENT_PATTERNS.some((p) => p.test(content))) return true;
            }
          }
        } catch { /* ignore read failure */ }
      }
      return false;
    });

    if (hits.length > 0) {
      level = 'L2';
      no_signal = false;
      evidence.push({
        id: `V3_${rule.id}`,
        kind: 'rule_hit',
        rule_id: rule.id,
        signal: 'hard',
        summary: `${rule.summary} (${hits.slice(0, 3).join(', ')})`,
        source: hits[0]
      });
    }
  }

  // Check CI Tooling Rule
  const ciRule = HARD_RULES.find((r) => r.id === 'HARD_CI_TOOLING');
  if (ciRule) {
    const ciHits = changedFiles.filter((f) => ciRule.patterns.some((p) => p.test(f.replace(/\\/g, '/'))));
    if (ciHits.length > 0) {
      no_signal = false;
      evidence.push({
        id: 'V3_HARD_CI_TOOLING',
        kind: 'rule_hit',
        rule_id: ciRule.id,
        signal: 'hard',
        summary: `${ciRule.summary} (${ciHits.slice(0, 3).join(', ')})`,
        source: ciHits[0]
      });
    }
  }

  // 2. Graphify AST Knowledge Graph Centrality & God Nodes Check
  // Escalates to L2 if changed files touch architectural hubs with high cross-file fan-in
  if (repoRoot) {
    try {
      const topoMetrics = getGraphTopologyMetrics(repoRoot);
      if (topoMetrics.available && topoMetrics.fileInDegree) {
        // High centrality threshold: >= 20 cross-file inbound dependencies
        // Exclude purely peripheral utility loggers or formats
        const GOD_NODE_THRESHOLD = 20;
        const hitHubs = [];

        const substantiveFiles = changedFiles.filter((f) => !isChangeMetadataFile(f));

        // Check 1: Physical changed files
        for (const f of substantiveFiles) {
          if (isTestOrDocFile(f)) continue;
          const norm = f.replace(/\\/g, '/');
          if (/(^|\/)(log|logger|logging|cliutil)\.[a-z0-9]+$/i.test(norm)) continue; // ignore pure logger / cli wrappers
          const inDegree = topoMetrics.fileInDegree[norm] || 0;
          if (inDegree >= GOD_NODE_THRESHOLD) {
            hitHubs.push({ file: norm, inDegree });
          }
        }

        // Check 2: Pre-implementation stages (no substantive changedFiles yet) — ground in explore.md query
        // IMPORTANT:
        //  a) Only inspect the ## Query: section (never the global ## Architectural hubs header).
        //  b) When Graphify outputs a BFS depth=2 traversal with `Start: [...]`, restrict matches to
        //     0-hop Start nodes so 2-hop neighbor hubs (e.g. leaf -> caller -> fs.js) do not trigger false positives.
        if (substantiveFiles.length === 0 && hitHubs.length === 0 && changeId) {
          try {
            const expPath = path.join(repoRoot, 'openspec', 'changes', changeId, 'explore.md');
            if (fs.existsSync(expPath)) {
              const expContent = fs.readFileSync(expPath, 'utf8');
              const queryMatch = expContent.match(/##\s*Query:[^\n]*\n([\s\S]*?)(?:\n##\s|$)/i);
              const queryContent = queryMatch ? queryMatch[1] : '';
              if (queryContent && !queryContent.includes('_(no matches)_') && !queryContent.includes('_(unavailable')) {
                const startHeaderMatch = queryContent.match(/\bStart:\s*\[([^\]]*)\]/);
                let directHitFiles = null;
                let startLabels = null;

                if (startHeaderMatch) {
                  startLabels = new Set();
                  const rawList = startHeaderMatch[1];
                  for (const m of rawList.matchAll(/['"]([^'"]+)['"]/g)) {
                    startLabels.add(m[1].trim());
                  }
                  directHitFiles = new Set();
                  for (const m of queryContent.matchAll(/^NODE\s+(.+?)\s+\[src=([^\s\]]+)/gm)) {
                    const nodeLabel = m[1].trim();
                    const nodeSrc = m[2].replace(/\\/g, '/');
                    if (startLabels.has(nodeLabel) && !isTestOrDocFile(nodeSrc)) {
                      directHitFiles.add(nodeSrc);
                    }
                  }
                }

                for (const [hubFile, inDeg] of (topoMetrics.topHubs || [])) {
                  if (inDeg >= GOD_NODE_THRESHOLD && !/(^|\/)(log|logger|logging|cliutil)\.[a-z0-9]+$/i.test(hubFile)) {
                    const baseName = path.basename(hubFile);
                    const matched = directHitFiles !== null
                      ? (directHitFiles.has(hubFile) || startLabels.has(hubFile) || startLabels.has(baseName))
                      : (queryContent.includes(hubFile) || queryContent.includes(baseName));
                    // Guard against fuzzy keyword false positives on pure-doc tasks (e.g. "key design docs"
                    // hitting auth.ts via "key"): require explicit file mention in requirement text.
                    if (matched && (!isPureDocIntent || isHubExplicitlyNamedInReq(hubFile, req))) {
                      hitHubs.push({ file: hubFile, inDegree: inDeg });
                    }
                  }
                }
              }
            }
          } catch { /* ignore explore read */ }
        }

        if (hitHubs.length > 0) {
          no_signal = false;
          if (level === 'L1') {
            level = 'L2';
          }
          const hubDesc = hitHubs.slice(0, 3).map((h) => `${h.file} (${h.inDegree} inbound refs)`).join(', ');
          evidence.push({
            id: 'V3_GRAPHIFY_GOD_NODE',
            kind: 'topology_centrality',
            signal: 'hard',
            summary: `Touches Graphify AST architectural hub: ${hubDesc}`,
            source: hitHubs[0].file
          });
        }
      }
    } catch {
      /* ignore graph metrics reading failure */
    }
  }

  // 3. Static Semantics Engine: Check L2 server contracts, migrations, schemas, manifests (symmetric head/baseRef)
  for (const f of changedFiles) {
    if (isTestOrDocFile(f)) continue;
    const sem = semanticsMap.get(f) || analyzeFileSemantics({ filePath: f, allChangedFiles: changedFiles });
    if (sem && sem.level === 'L2') {
      if (level === 'L1') level = 'L2';
      no_signal = false;
      for (const sig of sem.signals.filter((s) => s.level === 'L2')) {
        evidence.push({
          id: `V3_${sig.id}`,
          kind: 'static_semantics',
          signal: 'hard',
          summary: sig.summary,
          source: f
        });
      }
    }
  }

  return {
    level,
    confidence,
    evidence,
    unresolved,
    mandatory_human_review,
    no_signal
  };
}
