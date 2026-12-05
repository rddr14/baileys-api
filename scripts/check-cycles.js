#!/usr/bin/env node
'use strict';

/**
 * Detector de dependências circulares (P2-3, governança de DX).
 *
 * Varre `src/` procurando `require('<caminho relativo>')` entre módulos locais,
 * monta o grafo e procura ciclos de carregamento. Require LAZY (dentro de
 * funções/handlers) é tratado como aresta mais fraca: o script ignora ciclos
 * cuja ÚNICA aresta de retorno é lazy, para focar em ciclos de load-time.
 *
 * O ciclo lazy `connection ↔ connectionHandler` (require tardio no handler)
 * já existia em `main` e não é regressão; ele aparece só com `--strict`.
 *
 * Uso:  node scripts/check-cycles.js [dir=src] [--strict]
 * Saída: lista de ciclos e exit code 1 se houver ciclo relevante.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function listJsFiles(dir, acc = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) listJsFiles(full, acc);
        else if (entry.isFile() && entry.name.endsWith('.js')) acc.push(full);
    }
    return acc;
}

const REQUIRE_RE = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
const FUNCTION_RE = /\bfunction\b|=>\s*\{|^\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/m;

function resolveLocal(fromFile, spec) {
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
        try {
            if (fs.statSync(candidate).isFile()) return candidate;
        } catch (_) { /* ignora */ }
    }
    return null;
}

/**
 * Heurística de "require lazy": compara a profundidade de chaves `{`/`}` no
 * trecho até o require. Fora de bloco (nível 0) = eager; dentro de funções =
 * lazy. Suficiente para o estilo do repositório (sem code-gen).
 */
function isLazyRequire(source, index) {
    let depth = 0;
    for (let i = 0; i < index; i++) {
        const ch = source[i];
        if (ch === '{') depth += 1;
        else if (ch === '}') depth = Math.max(0, depth - 1);
    }
    return depth > 0;
}

/** Monta o grafo `arquivo -> Map(dep -> lazy?)` dentro de `targetDir`. */
function buildGraph(targetDir) {
    const files = listJsFiles(targetDir);
    const inScope = new Set(files);
    const graph = new Map();
    let lazyAware = true;
    for (const file of files) {
        const source = fs.readFileSync(file, 'utf8');
        lazyAware = lazyAware && FUNCTION_RE.test(source);
        const deps = new Map();
        let match;
        REQUIRE_RE.lastIndex = 0;
        // eslint-disable-next-line no-cond-assign
        while ((match = REQUIRE_RE.exec(source)) !== null) {
            const resolved = resolveLocal(file, match[1]);
            if (!resolved || !inScope.has(resolved)) continue;
            const lazy = isLazyRequire(source, match.index);
            // eager prevalece sobre lazy para o mesmo destino.
            deps.set(resolved, deps.has(resolved) ? deps.get(resolved) && lazy : lazy);
        }
        graph.set(file, deps);
    }
    return { graph, lazyAware };
}

/** Procura ciclos; `strict=false` ignora ciclos cuja aresta de retorno é lazy. */
function findCycles(graph, { strict = false } = {}) {
    const cycles = [];
    const seen = new Set();
    const visiting = new Set();
    const stack = [];

    function record(cycleStartIdx, edgeLazy) {
        const cycle = stack.slice(cycleStartIdx);
        const pathKey = cycle.join('>');
        const reverseKey = [...cycle].reverse().join('>');
        if (seen.has(pathKey) || seen.has(reverseKey)) return;
        const anyLazy = edgeLazy || cycle.some((node, i) => {
            const next = cycle[(i + 1) % cycle.length];
            return graph.get(node)?.get(next);
        });
        if (strict || !anyLazy) {
            seen.add(pathKey);
            cycles.push(cycle);
        }
    }

    function visit(node) {
        visiting.add(node);
        stack.push(node);
        for (const [dep, lazy] of graph.get(node) || []) {
            if (visiting.has(dep)) {
                record(stack.indexOf(dep), lazy);
            } else if (!stack.includes(dep) && !seen.has(dep)) {
                visit(dep);
            }
        }
        stack.pop();
        visiting.delete(node);
    }

    for (const node of graph.keys()) visit(node);
    return cycles;
}

function main() {
    const args = process.argv.slice(2);
    const strict = args.includes('--strict');
    const target = args.find((a) => !a.startsWith('--')) || 'src';
    const targetDir = path.isAbsolute(target) ? target : path.join(ROOT, target);
    const { graph } = buildGraph(targetDir);
    const cycles = findCycles(graph, { strict });
    const rel = (p) => path.relative(ROOT, p);

    if (cycles.length === 0) {
        const mode = strict ? 'strict' : 'load-time';
        console.log(`check-cycles: OK (${mode}) — ${graph.size} módulos, sem ciclos em ${target}`);
        return 0;
    }

    console.error(`check-cycles: ${cycles.length} ciclo(s) detectado(s)${strict ? '' : ' de load-time'}:`);
    for (const cycle of cycles) console.error('  ' + cycle.concat(cycle[0]).map(rel).join(' -> '));
    return 1;
}

if (require.main === module) {
    process.exitCode = main();
}

module.exports = {
    buildGraph,
    findCycles,
    isLazyRequire,
    resolveLocal,
    listJsFiles
};
