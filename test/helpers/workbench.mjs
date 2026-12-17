import {readFile} from 'node:fs/promises';

const publicDirectory = new URL('../../public/', import.meta.url);

export async function loadWorkbench() {
  const html = await readFile(new URL('index.html', publicDirectory), 'utf8');
  const paths = Array.from(html.matchAll(/<script src="\/([^"]+)"><\/script>/g), match => match[1]);
  const sources = await Promise.all(paths.map(path => readFile(new URL(path, publicDirectory), 'utf8')));
  return {html, scripts: sources.join('\n')};
}
