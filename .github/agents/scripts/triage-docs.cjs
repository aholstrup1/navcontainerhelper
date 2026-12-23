const { execFileSync } = require('node:child_process');
const path = require('node:path');

// Only tracked HEAD blobs selected by the checkout inventory are read. Issue
// text supplies search words, never a path, Git revision, or shell command.
function documentation(input) {
  const text = [input.title, input.body, ...input.followups].join('\n');
  const commands = [...new Set((text.match(/\b[A-Za-z]{2,12}-[A-Za-z][A-Za-z0-9]{2,48}\b/g) || []).map(s => s.toLowerCase()))].slice(0, 8);
  if (!commands.length) return [];
  const read = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const files = read('ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0');
  const snippets = [];
  for (const file of files) {
    const cmd = path.posix.basename(file, '.ps1').toLowerCase();
    const help = file.endsWith('.ps1') && (commands.includes(cmd) || commands.includes(cmd.replace('-nav', '-bc')));
    const guide = ['README.md','NavContainerHelper.md','CI_CD_Workshop.md'].includes(file);
    if (!help && !guide) continue;
    const blob = read('show', `HEAD:${file}`);
    const lines = (help ? /^\uFEFF?\s*<#([\s\S]*?)#>/.exec(blob)?.[1] || '' : blob).split(/\r?\n/);
    if (guide) {
      const i = lines.findIndex(line => commands.some(c => line.toLowerCase().includes(c)));
      if (i >= 0) snippets.push({source:file, excerpt:lines.slice(i,i+3).join('\n').slice(0,800)});
    } else {
      const sections = lines.join('\n').split(/(?=^\s*\.Parameter\s+)/im);
      const relevant = sections.filter(s => {
        const parameter = /^\s*\.Parameter\s+(\w+)/i.exec(s)?.[1];
        return parameter && new RegExp(`\\b${parameter}\\b`, 'i').test(text);
      });
      const excerpt = [sections[0], ...relevant].join('\n').trim().slice(0,3500);
      if (excerpt) snippets.push({source:file, excerpt});
    }
    if (snippets.length >= 5) break;
  }
  return snippets;
}
module.exports = {documentation};
