import {execFileSync} from 'node:child_process';
import {globSync, readFileSync} from 'node:fs';
import {Script} from 'node:vm';

const modules = globSync('{public,scripts,server,test}/**/*.{js,mjs}').sort();
for (const filename of modules) {
  execFileSync(process.execPath, ['--check', filename], {stdio: 'inherit'});
}

const pages = globSync('public/**/*.html').sort();
for (const filename of pages) {
  const html = readFileSync(filename, 'utf8');
  for (const script of html.matchAll(/<script\s*>([\s\S]*?)<\/script>/gi)) {
    const lineOffset = html.slice(0, script.index).split('\n').length - 1;
    new Script(script[1], {filename, lineOffset});
  }
}

console.log(`Syntax checked ${modules.length} JavaScript files and inline scripts in ${pages.length} HTML pages.`);
