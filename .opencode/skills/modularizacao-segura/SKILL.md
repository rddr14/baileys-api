# Skill: Modularização Segura (Strangler Fig)

Fluxo obrigatório para extrair código de arquivos grandes em `src/` **sem alterar
comportamento**. Cada fase move código, não o reescreve.

## Regras invioláveis

- **NÃO** alterar regras de negócio, contratos HTTP, códigos de status, formatos de
  payload ou nomes de funções exportadas.
- **NÃO** criar dependências circulares entre módulos.
- Manter o arquivo alvo com **no máximo 350 linhas** por arquivo final em `src/`.
- **Preservar a ordem exata de registro das rotas Express** (`router.get/post/...`).
  Ao dividir rotas, registre os sub-routers na mesma posição do original.

## Fluxo de extração

1. **Ler apenas o bloco alvo.** Não recarregue o arquivo inteiro; isole as funções,
   middlewares ou rotas a mover.
2. **Extrair para um módulo coeso** em `src/<dominio>/<assunto>.js` com **≤ 350 linhas**
   e uma responsabilidade clara. Movimente o código literalmente, sem reescrever.
3. **Manter fachada no arquivo original.** O arquivo original deve continuar exportando
   as mesmas funções/nomes (via `require` do novo módulo), preservando o contrato público.
4. **Preservar a ordem de rotas.** Se mover rotas, o sub-router deve ser montado
   (`router.use(...)`) exatamente no ponto onde as rotas estavam declaradas.
5. **Validar antes de commitar:**
   - Sintaxe: `find src tests -name '*.js' -exec node --check {} +`
   - Contrato: `npm run test:contract`
   - Sem imports circulares óbvios entre os novos módulos.
6. **Só então commitar a fase**, com mensagem no padrão `refactor(p00): ...`.

## Critério de conclusão

- `npm run test:contract` passa (snapshot idêntico ao de `tests/snapshots/contracts.json`).
- Nenhum arquivo em `src/` acima de 350 linhas (ou justificativa documentada).
- `docs/ai/SYSTEM_MAP.md` atualizado.
