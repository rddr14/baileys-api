---
description: Valida uma fase de refatoração (P00) — sintaxe, contrato, tamanho e imports circulares.
---

Valide a fase atual de refatoração executando **todos** os passos abaixo, na ordem.
Não altere código para "fazer passar" sem antes reportar o problema.

## 1. Checagem de sintaxe

```bash
find src tests -name '*.js' -exec node --check {} +
```

## 2. Teste de contrato

```bash
npm run test:contract
```

Se falhar por mudança intencional de contrato, gere o snapshot apenas se a mudança foi
aprovada: `npm run test:snapshot` e re-rode `npm run test:contract`.

## 3. Tamanho dos arquivos

```bash
wc -l src/*.js src/*/*.js 2>/dev/null | sort -n
```

Sinalize qualquer arquivo acima de **350 linhas**.

## 4. Imports circulares óbvios

Inspecione os `require` entre módulos de `src/` e verifique se dois módulos se importam
mutuamente (direta ou indiretamente). Se suspeitar de ciclo, reporte o caminho.

## 5. Resumo objetivo

Reporte no final, de forma curta:

- Sintaxe: PASSOU / FALHOU
- Contrato: PASSOU / FALHOU (nº de rotas e exports do snapshot)
- Tamanho: PASSOU / FALHOU (arquivos acima do limite)
- Ciclos: PASSOU / FALHOU (detalhar se houver)

**Resultado final da fase: PASSOU / FALHOU.**
