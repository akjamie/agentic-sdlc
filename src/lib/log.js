const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const paint = (code, text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);

export const log = {
  info: (msg = '') => process.stdout.write(`${msg}\n`),
  step: (msg) => process.stdout.write(`${paint(36, '•')} ${msg}\n`),
  ok: (msg) => process.stdout.write(`${paint(32, '\u2713')} ${msg}\n`),
  warn: (msg) => process.stderr.write(`${paint(33, '!')} ${msg}\n`),
  error: (msg) => process.stderr.write(`${paint(31, '\u00d7')} ${msg}\n`),
  hint: (msg) => process.stderr.write(`  ${paint(90, `hint: ${msg}`)}\n`),
  plain: (msg) => process.stdout.write(`${msg}\n`),
};

export const dim = (text) => paint(90, text);
export const bold = (text) => paint(1, text);
export const cyan = (text) => paint(36, text);
export const green = (text) => paint(32, text);
export const red = (text) => paint(31, text);
export const yellow = (text) => paint(33, text);
