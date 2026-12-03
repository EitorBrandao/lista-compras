# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Comandos

Não há build, lint, testes nem `package.json`: é HTML + JS (ES modules) puro, sem bundler. Para rodar localmente, sirva a pasta por HTTP (o service worker e os módulos não funcionam em `file://`), por exemplo `python -m http.server 8000` e abra `http://localhost:8000/`. O login com Google só funciona na URL cadastrada no Supabase (Site URL / Redirect URLs), então o fluxo completo de autenticação não roda em localhost sem ajustar essas URLs.

Deploy: GitHub Pages, "Deploy from branch" em `main` / raiz. Publicar é só dar push na `main`. Antes do push, suba `VERSAO` em `sw.js` (ver abaixo). O setup de Supabase, Google OAuth e Pages está no `README.md`.

## Arquitetura

App de lista de compras compartilhada, offline-first, sem framework: `index.html` (markup e todo o CSS inline), `app.js` (toda a lógica, um único módulo) e `sw.js`. O backend é Supabase (Postgres + Auth Google + Realtime), acessado direto do navegador via `@supabase/supabase-js` importado do CDN jsdelivr. `config.js` guarda `SUPABASE_URL` e `SUPABASE_ANON_KEY` (a anon key é pública por design; a proteção é o RLS). Os valores no repositório são placeholders.

### Dados e persistência (`app.js`)

- Estado em memória: `lista` (`{id, nome, convite}`), `items`, `fila`, `closed` (setores recolhidos). Tudo é espelhado no `localStorage` com as chaves do objeto `K`: `lc-lista`, `lc-itens`, `lc-fila`, `lc-prefs`, `lc-convite`, `lc-sync-em`. O logout apaga todas elas.
- Fluxo de uma alteração: muda `items` local na hora, salva, `enfileirar()` uma operação (`ins`, `upd` ou `del`) e `render()`. A fila é compactada por item (vários `upd` viram um; `del` sobre um `ins` ainda não enviado cancela os dois). Operações com `enviando = true` não são mescladas.
- `enviar()` esvazia a fila em ordem (`upsert`, `update`, `delete` na tabela `itens`). Erro de rede para e tenta depois; erro do servidor descarta a operação com `console.warn`. Dispara em: 300 ms após enfileirar, evento `online`, volta de visibilidade e `setInterval` de 15 s.
- `baixarTudo()` busca a lista inteira e reaplica a fila por cima (`aplicarFila`) para a alteração local pendente não "voltar atrás". O realtime (`conectarRealtime`) ignora eventos de itens que ainda estão na fila e assina `itens` sem filtro por `lista_id` de propósito (com RLS, eventos de DELETE só trazem o id); o filtro por lista é feito no callback.
- Conflito: última escrita vence, por campo (o patch só leva os campos alterados).
- `renderSeguro()` adia o redesenho enquanto há um item em edição (`editingId`); `render()` reconstrói o DOM da lista inteira via `innerHTML`, então qualquer texto de usuário precisa passar por `esc()`.
- Itens têm `id` gerado no cliente (`crypto.randomUUID()`), o que permite criar offline. Lojas (`STORES`) e setores (`CATS`) são listas fixas no topo de `app.js`; valores fora delas ainda aparecem, ao final.
- Convite: `?convite=CODIGO` na URL é guardado em `lc-convite` e removido da URL antes do login (o redirect do OAuth a perderia); depois do login, a RPC `entrar_na_lista` consome o código.

### Banco (`supabase/`)

Rodar `01-schema.sql`, `02-convite-e-carimbo.sql` e `03-ordem.sql` (nessa ordem) no SQL Editor (não há migrações automáticas). Pontos que o front assume:
- `criar_lista` e `entrar_na_lista` são RPCs `SECURITY DEFINER`; o app não faz insert direto em `listas` (a policy de leitura rodaria antes do trigger que cria o membro e falharia).
- O trigger `ao_mexer_no_item` (before insert/update) carimba `comprado_por`, `comprado_por_nome` e `atualizado_em` no banco; o cliente só simula `comprado_por_nome` localmente (`meuNome`) até a sincronização.
- `itens` tem `replica identity full` e está na publicação `supabase_realtime`.
- `CAMPOS` em `app.js` é a lista de colunas lida de `itens`; mudou coluna no schema, mude lá, em `aplicarFila` e no mapeamento do callback do realtime. `ordem` (inteiro, nulo por padrão, compartilhado) é a ordem manual dentro de cada `loja|setor`: `ordenar()` põe itens com `ordem` primeiro e o resto por nome; o modo Reordenar (▲▼) renumera 1..n e `alterarVarios()` grava só quem mudou; "A–Z" volta `ordem` a null. `criarItem` não envia `ordem`.

### Service worker e PWA

- `sw.js`: cache `VERSAO` (`lc-vN`) com pré-cache de `APP` (arquivos do app, com caminhos relativos `./...`) e `CDN` (supabase-js e Google Fonts, em best-effort). Mesmo origin: rede primeiro, cache se offline (navegação cai em `./index.html`). CDN: cache primeiro. Requisições a `*.supabase.co` nunca passam pelo cache. No `activate`, apaga caches de outras versões.
- Ao alterar qualquer arquivo publicado, suba `VERSAO` em `sw.js` (o README exige; sem isso o celular pode continuar com a versão antiga). Arquivo novo que o app precise offline deve entrar na lista `APP`. Se mudar a URL do CDN no `app.js` ou no `index.html`, atualize também `CDN`, senão o app não abre offline.
- Todos os caminhos são relativos (`./`, `icons/...`, `scope: "./"`, `start_url: "./"`) porque o Pages serve em subcaminho (`/lista-compras/`). Não use caminhos começando com `/`.
- `manifest.webmanifest` referencia `icons/icon-192.png`, `icon-512.png`, `icon-512-maskable.png` e `icon.svg`; `theme_color` `#16203B` e `background_color` `#F1EAD3` também aparecem no `<meta theme-color>` do `index.html`.
