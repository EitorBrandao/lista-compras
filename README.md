# Lista de compras

Lista de compras compartilhada, instalável no celular (PWA) e **offline-first**:
marca item sem sinal no meio do mercado, e sincroniza quando a rede volta.

- Front: HTML + JS puro, sem build. Hospedado no GitHub Pages.
- Back: Supabase (Postgres + Auth com Google + Realtime). Acesso protegido por RLS.

## Como funciona o offline

```
toque → lista local (localStorage) → fila de alterações → Supabase
                                                       ↓
                       outro celular ← realtime ←──────┘
```

- O service worker guarda o app no aparelho; abre sem internet.
- Toda alteração entra numa fila persistida. Várias mudanças no mesmo item
  viram uma só (marcar e desmarcar 5× offline sobe como um update).
- Ao voltar a rede, a fila sobe em ordem; depois o app baixa a lista inteira
  e reaplica o que ainda estiver pendente por cima.
- Conflito: vale a última escrita, campo a campo. Se os dois mudarem a
  quantidade do mesmo item offline, fica a de quem sincronizar por último.
- Item com borda tracejada = alteração ainda não sincronizada.

## Setup (uma vez)

### 1. Supabase
1. Crie o projeto em supabase.com.
2. SQL Editor → rode, nesta ordem, `supabase/01-schema.sql`, `supabase/02-convite-e-carimbo.sql` e `supabase/03-ordem.sql`.
3. Project Settings → API: copie a **Project URL** e a **anon key** para `config.js`.

### 2. Google
1. console.cloud.google.com → APIs e serviços → Tela de consentimento OAuth
   (tipo Externo; adicione seu e-mail e o da Ju como usuários de teste).
2. Credenciais → Criar credencial → ID do cliente OAuth → Aplicativo da Web.
3. Em **URIs de redirecionamento autorizados**, cole a Callback URL que aparece
   no Supabase em Authentication → Providers → Google
   (formato `https://SEU-PROJETO.supabase.co/auth/v1/callback`).
4. Copie Client ID e Client Secret pro provider Google no Supabase e ative.

### 3. Supabase → Authentication → URL Configuration
- Site URL: `https://eitorbrandao.github.io/lista-compras/`
- Redirect URLs: a mesma URL.

### 4. GitHub Pages
```bash
git init && git add . && git commit -m "lista de compras PWA"
git branch -M main
git remote add origin git@github.com:EitorBrandao/lista-compras.git
git push -u origin main
```
Settings → Pages → Deploy from branch → `main` / root.

## Primeiro uso
1. Abra o link no Chrome do celular → **Entrar com Google** → **Criar** lista.
2. **Importar** → cole a exportação do app antigo (botão Exportar do artifact).
3. **Convidar** → mande o link pra Ju. Ela abre, entra com o Google e cai na mesma lista.
4. Nos dois celulares: menu do Chrome → **Adicionar à tela inicial**.

## Atualizando o app
Mudou algum arquivo? Suba o número em `VERSAO` no `sw.js` antes do push,
senão o celular continua servindo a versão antiga do cache.
