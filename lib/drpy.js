'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const acorn = require('acorn');

function compileModule(source, imports) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const edits = [], exports = [], prelude = [], dependencies = [];
  let esm = false;
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      esm = true;
      const index = dependencies.length;
      dependencies.push(imports.get(node.source.value));
      for (const item of node.specifiers) {
        const value = item.type === 'ImportDefaultSpecifier'
          ? node.source.value.includes('cheerio')
            ? `Object.assign({}, __imports[${index}].default, __imports[${index}])`
            : `__imports[${index}].default`
          : item.type === 'ImportNamespaceSpecifier' ? `__imports[${index}]`
            : `__imports[${index}][${JSON.stringify(item.imported.name || item.imported.value)}]`;
        prelude.push(`const ${item.local.name} = ${value};`);
      }
      edits.push([node.start, node.end, '']);
    } else if (node.type === 'ExportDefaultDeclaration') {
      esm = true;
      edits.push([node.start, node.declaration.start, '__exports.default = ']);
      edits.push([node.end, node.end, ';']);
    } else if (node.type === 'ExportNamedDeclaration') {
      esm = true;
      if (node.declaration) {
        edits.push([node.start, node.declaration.start, '']);
        const names = node.declaration.id ? [node.declaration.id.name]
          : node.declaration.declarations.map(d => d.id.name);
        for (const name of names) exports.push(`__exports[${JSON.stringify(name)}] = ${name};`);
      } else {
        if (node.source) throw new Error('暂不支持 JS 模块转导出');
        for (const item of node.specifiers) exports.push(`__exports[${JSON.stringify(item.exported.name || item.exported.value)}] = ${item.local.name};`);
        edits.push([node.start, node.end, '']);
      }
    }
  }
  for (const [start, end, replacement] of edits.sort((a,b) => b[0] - a[0])) {
    source = source.slice(0, start) + replacement + source.slice(end);
  }
  return { kind: 'drpy-module', dependencies, esm,
    code: esm ? `(function(__imports) { const __exports = {};\n${prelude.join('\n')}\n${source}\n${exports.join('\n')}\nreturn __exports; })` : source };
}

// drpy's Android asset imports are distributed beside the engine in web configs.
function dependencyUrl(engineUrl, moduleUrl, reference) {
  return new URL(reference.startsWith('assets://') ? reference.split('/').pop() : reference,
    reference.startsWith('assets://') ? engineUrl : moduleUrl).toString();
}

async function materializeScripts(site, cacheRoot, port, fetchText) {
  const bundle = crypto.createHash('sha256').update(site.api).digest('hex').slice(0, 24);
  const directory = path.join(cacheRoot, bundle);
  fs.mkdirSync(directory, { recursive: true });
  const modules = new Map();
  async function load(url, rule = false) {
    if (modules.has(url)) return modules.get(url);
    if (modules.size >= 32) throw new Error('JS 源依赖超过 32 个模块');
    const filename = crypto.createHash('sha256').update(url).digest('hex').slice(0, 24) + '.js';
    const local = `http://127.0.0.1:${port}/local/js/${bundle}/${filename}`;
    modules.set(url, local);
    const rawFile = path.join(directory, filename + '.source');
    let source;
    if (fs.existsSync(rawFile) && Date.now() - fs.statSync(rawFile).mtimeMs < 10 * 60 * 1000) {
      source = fs.readFileSync(rawFile, 'utf8');
    } else try {
      source = await fetchText(url);
      fs.writeFileSync(rawFile, source);
    } catch (error) {
      if (!fs.existsSync(rawFile)) throw error;
      source = fs.readFileSync(rawFile, 'utf8');
    }
    if (!rule) {
      const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
      const imports = new Map();
      for (const entry of ast.body.filter(node => node.type === 'ImportDeclaration')) {
        const dependency = dependencyUrl(site.api, url, entry.source.value);
        imports.set(entry.source.value, await load(dependency));
      }
      source = JSON.stringify(compileModule(source, imports));
    }
    fs.writeFileSync(path.join(directory, filename), source);
    return local;
  }
  return { api: await load(site.api), ext: await load(site.ext, true) };
}

module.exports = { dependencyUrl, materializeScripts, compileModule };
