// Lista de compras — offline-first com Supabase.
//
// Como os dados andam:
//   toque → altera a lista local na hora → entra na FILA → a fila sobe pro
//   Supabase quando tem rede. Mudanças da outra pessoa chegam pelo realtime.
// A lista e a fila ficam no localStorage, então o app abre e funciona
// mesmo sem sinal; nada se perde se fechar o app no meio.

import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});

const STORES = ["Assaí", "Pepe"];
const CATS = ["Hortifrúti","Açougue e frios","Frios e laticínios","Congelados","Mercearia","Padaria","Bebidas","Limpeza","Higiene"];
const CAMPOS = "id,nome,loja,setor,qtd,comprado,comprado_por_nome,ordem";

// ---------------------------------------------------------------------------
// Armazenamento local
// ---------------------------------------------------------------------------
const K = {
  lista: "lc-lista", itens: "lc-itens", fila: "lc-fila",
  prefs: "lc-prefs", convite: "lc-convite", sync: "lc-sync-em"
};
const LS = {
  get(k, d){ try{ const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); }catch{ return d; } },
  set(k, v){ try{ v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); }catch{} }
};

let lista   = LS.get(K.lista, null);   // {id, nome, convite}
let items   = LS.get(K.itens, []);
let fila    = LS.get(K.fila, []);      // operações esperando rede
let closed  = new Set(LS.get(K.prefs, {}).closed || []);
let syncEm  = LS.get(K.sync, null);
let user = null, meuNome = "";
let filter = "all", query = "", editingId = null, renderPendente = false, reordenando = false;
let iniciado = false, canal = null;

const $ = id => document.getElementById(id);
const salvarItens = () => LS.set(K.itens, items);
const salvarFila  = () => LS.set(K.fila, fila);
const salvarPrefs = () => LS.set(K.prefs, { closed: [...closed] });

// ---------------------------------------------------------------------------
// Fila de sincronização
// Uma operação por item sempre que possível: marcar e desmarcar 5 vezes
// offline vira um único update quando a rede volta.
// ---------------------------------------------------------------------------
function enfileirar(op){
  // não mexe em operação que já está a caminho do servidor
  let i = -1;
  for(let j = fila.length - 1; j >= 0; j--){
    if(fila[j].id === op.id && !fila[j].enviando){ i = j; break; }
  }
  if(i < 0){
    fila.push(op);
  }else{
    const ant = fila[i];
    if(op.t === "upd"){
      if(ant.t === "ins") ant.row = { ...ant.row, ...op.patch };
      else if(ant.t === "upd") ant.patch = { ...ant.patch, ...op.patch };
    }else if(op.t === "del"){
      if(ant.t === "ins") fila.splice(i, 1);   // nunca chegou no servidor: some e pronto
      else fila[i] = op;
    }else{
      fila.push(op);
    }
  }
  salvarFila();
  enviarLogo();
}

let timerEnvio = null;
function enviarLogo(){ clearTimeout(timerEnvio); timerEnvio = setTimeout(enviar, 300); }

function erroDeRede(e){
  if(!navigator.onLine) return true;
  const msg = String(e?.message || e || "");
  return /fetch|network|load failed|timeout|abort/i.test(msg) || e?.status === 0 || e?.status === 401 || e?.code === "PGRST301";
}

let enviando = false;
async function enviar(){
  if(enviando || !fila.length || !user || !navigator.onLine) { mostrarStatus(); return; }
  enviando = true; mostrarStatus();
  try{
    while(fila.length){
      const op = fila[0];
      op.enviando = true;
      let res;
      try{
        if(op.t === "ins")      res = await sb.from("itens").upsert(op.row);
        else if(op.t === "upd") res = await sb.from("itens").update(op.patch).eq("id", op.id);
        else                    res = await sb.from("itens").delete().eq("id", op.id);
      }catch(e){ res = { error: e }; }

      if(res.error){
        op.enviando = false;
        if(erroDeRede(res.error)) break;                     // tenta de novo depois
        console.warn("Operação recusada pelo servidor, descartada:", op, res.error);
      }
      fila.shift();
      salvarFila();
    }
    if(!fila.length){ syncEm = Date.now(); LS.set(K.sync, syncEm); }
  }finally{
    enviando = false;
    fila.forEach(o => o.enviando = false);
    mostrarStatus();
    renderSeguro();
  }
}

// Lista do servidor + o que ainda está na fila por cima, pra nenhuma
// alteração local "voltar atrás" enquanto não sobe.
function aplicarFila(rows){
  const m = new Map(rows.map(r => [r.id, r]));
  for(const op of fila){
    if(op.t === "ins"){
      m.set(op.id, { ...op.row, comprado_por_nome: op.row.comprado ? meuNome : null });
    }else if(op.t === "upd"){
      const r = m.get(op.id);
      if(!r) continue;
      const extra = "comprado" in op.patch ? { comprado_por_nome: op.patch.comprado ? meuNome : null } : {};
      m.set(op.id, { ...r, ...op.patch, ...extra });
    }else{
      m.delete(op.id);
    }
  }
  return [...m.values()];
}

async function baixarTudo(){
  if(!user || !lista || !navigator.onLine) return;
  const { data, error } = await sb.from("itens").select(CAMPOS).eq("lista_id", lista.id);
  if(error) return;
  items = aplicarFila(data);
  salvarItens();
  if(!fila.length){ syncEm = Date.now(); LS.set(K.sync, syncEm); }
  renderSeguro();
}

function conectarRealtime(){
  if(canal || !lista) return;
  // Sem filtro no canal: com RLS, eventos de DELETE chegam só com o id,
  // e um filtro por lista_id faria eles sumirem. O RLS já garante que só
  // chegam itens das suas listas; o if abaixo separa a lista aberta.
  canal = sb.channel("itens-" + lista.id)
    .on("postgres_changes", { event: "*", schema: "public", table: "itens" }, p => {
      const pendentes = new Set(fila.map(o => o.id));
      if(p.eventType === "DELETE"){
        const id = p.old?.id;
        if(!id || pendentes.has(id)) return;
        items = items.filter(i => i.id !== id);
      }else{
        const r = p.new;
        if(r.lista_id !== lista.id || pendentes.has(r.id)) return;
        const linha = { id:r.id, nome:r.nome, loja:r.loja, setor:r.setor, qtd:r.qtd,
                        comprado:r.comprado, comprado_por_nome:r.comprado_por_nome, ordem:r.ordem };
        const i = items.findIndex(x => x.id === r.id);
        if(i < 0) items.push(linha); else items[i] = linha;
      }
      salvarItens();
      renderSeguro();
    })
    .subscribe(status => {
      if(status === "SUBSCRIBED") baixarTudo();   // cobre o que mudou enquanto estava fora
    });
}

// ---------------------------------------------------------------------------
// Mudanças locais
// ---------------------------------------------------------------------------
function alterar(id, patch){ alterarVarios([[id, patch]]); }

// Vários itens de uma vez, com um único salvar e um único render.
function alterarVarios(pares){
  pares.forEach(([id, patch]) => {
    const it = items.find(i => i.id === id);
    if(!it) return;
    Object.assign(it, patch);
    if("comprado" in patch) it.comprado_por_nome = patch.comprado ? meuNome : null;
    enfileirar({ t: "upd", id, patch });
  });
  salvarItens();
  render();
}

// Ordem dentro do setor: itens com `ordem` primeiro (crescente); o resto, por nome.
const porNome = (a, b) => a.nome.localeCompare(b.nome, "pt-BR", { sensitivity: "base" });
function ordenar(arr){
  return arr.slice().sort((a, b) => {
    const x = a.ordem ?? null, y = b.ordem ?? null;
    if(x != null && y != null && x !== y) return x - y;
    if((x != null) !== (y != null)) return x != null ? -1 : 1;
    return porNome(a, b);
  });
}

function mover(id, dir){
  const it = items.find(i => i.id === id);
  if(!it) return;
  const grupo = ordenar(items.filter(i => i.loja === it.loja && i.setor === it.setor));
  // Com filtro/busca ativos, troca com o vizinho visível (não com um item oculto).
  const vis = grupo.filter(visivel);
  const v = vis.indexOf(it), viz = vis[v + dir];
  if(!viz) return;
  const a = grupo.indexOf(it), b = grupo.indexOf(viz);
  [grupo[a], grupo[b]] = [grupo[b], grupo[a]];
  alterarVarios(grupo.flatMap((g, n) => g.ordem !== n + 1 ? [[g.id, { ordem: n + 1 }]] : []));
}

// Volta pra ordem alfabética: tira o `ordem` de quem tem (de um setor ou de todos).
function ordemAlfabetica(key){
  const com = items.filter(i => i.ordem != null && (!key || i.loja + "|" + i.setor === key));
  if(!com.length) return;
  const onde = key ? "deste setor" : "da lista";
  if(!confirm(`Voltar a ordem ${onde} para alfabética? A ordem manual será perdida.`)) return;
  alterarVarios(com.map(i => [i.id, { ordem: null }]));
}

function criarItem({ nome, loja, setor, qtd = 1, comprado = false }){
  const row = { id: crypto.randomUUID(), lista_id: lista.id, nome, loja, setor, qtd, comprado };
  items.push({ ...row, comprado_por_nome: comprado ? meuNome : null });
  salvarItens();
  enfileirar({ t: "ins", id: row.id, row });
}

// Próxima loja da lista (com 2 lojas, é a outra). Usada para mover o item sem apagar.
function outraLoja(loja){
  const i = STORES.indexOf(loja);
  return STORES[(i + 1) % STORES.length];
}

function apagarItem(id){
  const it = items.find(i => i.id === id);
  items = items.filter(i => i.id !== id);
  salvarItens();
  enfileirar({ t: "del", id });
  render();
  if(it) avisoDesfazer(it);
}

// Mini pop-up de 5 s com "Desfazer" depois de excluir um item.
let timerDesfazer = null;
function avisoDesfazer(it){
  let el = $("undoToast");
  if(!el){
    el = document.createElement("div");
    el.id = "undoToast";
    el.setAttribute("role", "status");
    document.body.appendChild(el);
  }
  el.innerHTML = `<span></span><button type="button">Desfazer</button>`;
  el.firstChild.textContent = `"${it.nome}" removido`;
  el.hidden = false;
  clearTimeout(timerDesfazer);
  const fechar = () => { el.hidden = true; };
  el.querySelector("button").onclick = () => {
    clearTimeout(timerDesfazer);
    fechar();
    if(items.some(i => i.id === it.id)) return;
    const row = { id: it.id, lista_id: lista.id, nome: it.nome, loja: it.loja, setor: it.setor,
                  qtd: it.qtd, comprado: it.comprado, ordem: it.ordem ?? null };
    items.push({ ...it });
    salvarItens();
    enfileirar({ t: "ins", id: it.id, row });
    render();
  };
  timerDesfazer = setTimeout(fechar, 5000);
}

// ---------------------------------------------------------------------------
// Telas
// ---------------------------------------------------------------------------
function mostrar(tela){
  $("gateLogin").hidden = tela !== "login";
  $("gateLista").hidden = tela !== "lista";
  $("app").hidden       = tela !== "app";
  $("meter").hidden     = tela !== "app";
  if(lista) $("listName").textContent = lista.nome + " · Assaí & Pepe";
  mostrarStatus();
}

function mostrarStatus(){
  const dot = $("dot"), txt = $("syncTxt");
  const n = fila.length;
  const hora = syncEm ? new Date(syncEm).toLocaleTimeString("pt-BR", { hour:"2-digit", minute:"2-digit" }) : null;

  if(!user && lista){
    dot.className = "dot off";
    txt.textContent = n ? `desconectado · ${n} pendente(s)` : "desconectado";
  }else if(!navigator.onLine){
    dot.className = "dot off";
    txt.textContent = n ? `sem internet · ${n} salvo(s) no aparelho` : "sem internet · lista salva";
  }else if(n){
    dot.className = "dot pend";
    txt.textContent = `sincronizando ${n}…`;
  }else{
    dot.className = "dot";
    txt.textContent = hora ? `sincronizado ${hora}` : "conectado";
  }

  const me = $("meName");
  me.innerHTML = "";
  if(user){
    me.textContent = meuNome;
  }else if(lista){
    const b = document.createElement("button");
    b.className = "chip"; b.textContent = "Entrar";
    b.onclick = entrarGoogle;
    me.appendChild(b);
  }
}

function erro(el, msg){ $(el).textContent = msg; $(el).hidden = !msg; }

// ---------------------------------------------------------------------------
// Renderização (mesma lógica do artifact)
// ---------------------------------------------------------------------------
const fold = s => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const esc  = s => String(s).replace(/[&<>"]/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c]));

function marcar(nome){
  if(!query) return esc(nome);
  const i = fold(nome).indexOf(query);
  if(i < 0) return esc(nome);
  return esc(nome.slice(0, i)) + `<span class="hit">${esc(nome.slice(i, i + query.length))}</span>` + esc(nome.slice(i + query.length));
}

function visivel(it){
  const porFiltro = filter === "all" || (filter === "done" ? it.comprado : !it.comprado);
  return porFiltro && (!query || fold(it.nome).includes(query) || fold(it.setor).includes(query));
}

// Atualizações vindas de fora não redesenham a tela enquanto você digita.
function renderSeguro(){ if(editingId){ renderPendente = true; return; } render(); }

function render(){
  if($("app").hidden) return;
  const total = items.length, feitos = items.filter(i => i.comprado).length;
  $("fill").style.width = total ? (feitos / total * 100) + "%" : "0%";
  $("mLeft").textContent = (total - feitos) + " itens faltando";
  $("mRight").textContent = feitos + "/" + total;

  const pend = new Set(fila.map(o => o.id));
  const root = $("list");
  root.innerHTML = "";

  const lojas = STORES.concat([...new Set(items.map(i => i.loja))].filter(s => !STORES.includes(s)));
  lojas.forEach(loja => {
    const daLoja = items.filter(i => i.loja === loja);
    const vis = daLoja.filter(visivel);
    if(!vis.length) return;

    const box = document.createElement("section");
    box.className = "store";
    box.innerHTML = `<div class="store-head"><span class="store-name">${esc(loja)}</span>
      <span class="store-count">${daLoja.filter(i => !i.comprado).length} de ${daLoja.length} pendentes</span></div>`;

    const setores = CATS.concat([...new Set(daLoja.map(i => i.setor))].filter(c => !CATS.includes(c)));
    setores.forEach(setor => {
      const lista_ = ordenar(vis.filter(i => i.setor === setor));
      if(!lista_.length) return;
      const key = loja + "|" + setor;
      const sec = document.createElement("div");
      sec.className = "cat";
      sec.dataset.open = query ? true : !closed.has(key);
      sec.innerHTML = `<button class="cat-head" data-key="${esc(key)}"><span class="caret">▼</span>${esc(setor)}
        ${reordenando && daLoja.some(i => i.setor === setor && i.ordem != null) ? `<span class="az" role="button" data-az="${esc(key)}">A–Z</span>` : ""}<span class="n">${daLoja.filter(i => i.setor === setor && !i.comprado).length}</span></button>`;
      const ul = document.createElement("ul");
      lista_.forEach((it, pos) => {
        const li = document.createElement("li");
        li.className = [it.comprado && "done", editingId === it.id && "editing", pend.has(it.id) && "pending"].filter(Boolean).join(" ");
        li.dataset.id = it.id;
        li.innerHTML = `<span class="box">✓</span>
          ${editingId === it.id
            ? `<input class="edit" type="text" value="${esc(it.nome)}" data-edit="${it.id}" autocomplete="off" enterkeyhint="done">`
            : `<span class="name">${marcar(it.nome)}${it.comprado && it.comprado_por_nome ? `<span class="by">${esc(it.comprado_por_nome.split(" ")[0])}</span>` : ""}</span>`}
          ${reordenando
            ? `<span class="mov">
            <button data-mov="-1" data-id="${it.id}" aria-label="Subir ${esc(it.nome)}"${pos === 0 ? " disabled" : ""}>▲</button>
            <button data-mov="1" data-id="${it.id}" aria-label="Descer ${esc(it.nome)}"${pos === lista_.length - 1 ? " disabled" : ""}>▼</button>
            <button class="troca" data-troca="${it.id}" aria-label="Mover ${esc(it.nome)} para ${esc(outraLoja(it.loja))}">⇄ ${esc(outraLoja(it.loja))}</button>
          </span>`
            : `<span class="qty">
            <button data-step="-1" data-id="${it.id}" aria-label="Menos um ${esc(it.nome)}"${it.qtd <= 1 ? " disabled" : ""}>−</button>
            <span class="num${it.qtd === 1 ? " one" : ""}">${it.qtd}</span>
            <button data-step="1" data-id="${it.id}" aria-label="Mais um ${esc(it.nome)}">+</button>
          </span>
          <button class="del" data-del="${it.id}" aria-label="Remover ${esc(it.nome)}">×</button>`}`;
        ul.appendChild(li);
      });
      sec.appendChild(ul);
      box.appendChild(sec);
    });
    root.appendChild(box);
  });

  if(!root.children.length){
    root.innerHTML = `<div class="store"><p class="empty">${
      query ? "Nenhum item com esse nome. Dá pra adicionar pelo campo aí em cima."
            : items.length ? "Nada aqui com esse filtro."
            : "Lista vazia. Adicione itens acima, ou use Importar pra trazer a lista antiga."}</p></div>`;
  }

  const tg = $("toggleAll");
  tg.textContent = todosFechados() ? "Expandir tudo" : "Recolher tudo";
  tg.disabled = !!query || !items.length;
  $("azBtn").hidden = !reordenando;

  if(editingId){
    const inp = document.querySelector("input.edit");
    if(inp){ inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }
}

// ---------------------------------------------------------------------------
// Interações
// ---------------------------------------------------------------------------
const listEl = $("list");
let pressTimer = null, pressXY = null, suprimirClique = false;

function confirmarEdicao(inp, manter){
  const it = items.find(i => i.id === inp.dataset.edit);
  editingId = null;
  const v = inp.value.trim();
  if(it && manter && v && v !== it.nome) alterar(it.id, { nome: v });
  else render();
  if(renderPendente){ renderPendente = false; render(); }
}

listEl.addEventListener("pointerdown", e => {
  if(reordenando || e.target.closest("button, input, [data-az]")) return;
  const li = e.target.closest("li");
  if(!li) return;
  pressXY = { x: e.clientX, y: e.clientY };
  pressTimer = setTimeout(() => {
    pressTimer = null; suprimirClique = true;
    if(navigator.vibrate) navigator.vibrate(15);
    editingId = li.dataset.id;
    render();
  }, 500);
});
const cancelarToque = () => { if(pressTimer){ clearTimeout(pressTimer); pressTimer = null; } };
["pointerup", "pointercancel", "pointerleave"].forEach(ev => listEl.addEventListener(ev, cancelarToque));
listEl.addEventListener("pointermove", e => {
  if(pressTimer && pressXY && (Math.abs(e.clientX - pressXY.x) > 10 || Math.abs(e.clientY - pressXY.y) > 10)) cancelarToque();
});
listEl.addEventListener("contextmenu", e => { if(e.target.closest("li")) e.preventDefault(); });
listEl.addEventListener("keydown", e => {
  const inp = e.target.closest("input.edit");
  if(!inp) return;
  if(e.key === "Enter") confirmarEdicao(inp, true);
  if(e.key === "Escape") confirmarEdicao(inp, false);
});
listEl.addEventListener("focusout", e => {
  const inp = e.target.closest("input.edit");
  if(inp && editingId) confirmarEdicao(inp, true);
});

listEl.addEventListener("click", e => {
  if(suprimirClique){ suprimirClique = false; return; }
  if(e.target.closest("input.edit")) return;

  const mov = e.target.closest("[data-mov]");
  if(mov){ mover(mov.dataset.id, Number(mov.dataset.mov)); return; }
  const az = e.target.closest("[data-az]");
  if(az){ ordemAlfabetica(az.dataset.az); return; }
  const step = e.target.closest("[data-step]");
  if(step){
    const it = items.find(i => i.id === step.dataset.id);
    if(it) alterar(it.id, { qtd: Math.max(1, Math.min(99, it.qtd + Number(step.dataset.step))) });
    return;
  }
  const troca = e.target.closest("[data-troca]");
  if(troca){
    const it = items.find(i => i.id === troca.dataset.troca);
    if(it) alterar(it.id, { loja: outraLoja(it.loja), ordem: null });
    return;
  }
  const del = e.target.closest("[data-del]");
  if(del){ apagarItem(del.dataset.del); return; }

  const head = e.target.closest(".cat-head");
  if(head){
    const k = head.dataset.key;
    closed.has(k) ? closed.delete(k) : closed.add(k);
    salvarPrefs(); render(); return;
  }
  const li = e.target.closest("li");
  if(li && !reordenando){
    const it = items.find(i => i.id === li.dataset.id);
    if(it) alterar(it.id, { comprado: !it.comprado });
  }
});

document.querySelectorAll(".chip[data-f]").forEach(c => c.addEventListener("click", () => {
  filter = c.dataset.f;
  document.querySelectorAll(".chip[data-f]").forEach(x => x.setAttribute("aria-pressed", x === c));
  render();
}));

// Expandir/recolher todos os setores presentes na lista.
const chavesSetores = () => [...new Set(items.map(i => i.loja + "|" + i.setor))];
const todosFechados = () => { const ks = chavesSetores(); return ks.length > 0 && ks.every(k => closed.has(k)); };
$("toggleAll").addEventListener("click", () => {
  if(todosFechados()) chavesSetores().forEach(k => closed.delete(k));
  else chavesSetores().forEach(k => closed.add(k));
  salvarPrefs(); render();
});

// Modo Editar itens: funciona junto com filtro e busca; troca qtd/× por ▲▼ e ⇄ (mover de loja).
$("reorderBtn").addEventListener("click", () => {
  reordenando = !reordenando;
  $("reorderBtn").setAttribute("aria-pressed", reordenando);
  document.body.classList.toggle("reordenando", reordenando);
  render();
});
$("azBtn").addEventListener("click", () => ordemAlfabetica());

const qInput = $("q");
qInput.addEventListener("input", () => {
  query = fold(qInput.value.trim());
  $("qClear").hidden = !qInput.value;
  render();
});
$("qClear").addEventListener("click", () => {
  qInput.value = ""; query = ""; $("qClear").hidden = true; qInput.focus(); render();
});

function adicionar(){
  const nome = $("newName").value.trim();
  if(!nome || !lista) return;
  criarItem({ nome, loja: $("newStore").value, setor: $("newCat").value });
  $("newName").value = "";
  render();
}
$("addBtn").addEventListener("click", adicionar);
$("newName").addEventListener("keydown", e => { if(e.key === "Enter") adicionar(); });
STORES.forEach(s => $("newStore").add(new Option(s, s)));
CATS.forEach(c => $("newCat").add(new Option(c, c)));

$("uncheckBtn").addEventListener("click", () => {
  items.filter(i => i.comprado).forEach(i => alterar(i.id, { comprado: false }));
});

// ---- painel: convite, exportar, importar ----
const painel = $("panel");
function abrirPainel(texto, valor, somenteLeitura, acoes){
  painel.hidden = false;
  $("panelHelp").innerHTML = texto;
  $("panelText").value = valor;
  $("panelText").readOnly = somenteLeitura;
  const row = $("panelActions");
  row.innerHTML = "";
  acoes.forEach(([rotulo, fn, ghost]) => {
    const b = document.createElement("button");
    b.className = "btn" + (ghost ? " ghost" : "");
    b.textContent = rotulo; b.onclick = fn;
    row.appendChild(b);
  });
  painel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
const fecharPainel = () => { painel.hidden = true; };
async function copiar(){
  try{ await navigator.clipboard.writeText($("panelText").value); }catch{ $("panelText").select(); }
}

$("shareBtn").addEventListener("click", async () => {
  if(!lista) return;
  const link = location.origin + location.pathname + "?convite=" + lista.convite;
  if(navigator.share){
    try{ await navigator.share({ title: "Lista de compras", text: "Entra na nossa lista de compras:", url: link }); return; }
    catch(e){ if(e.name === "AbortError") return; }
  }
  abrirPainel("Mande este link. Quem abrir entra com o Google e já cai nesta lista.",
              link, true, [["Copiar", copiar], ["Fechar", fecharPainel, true]]);
});

$("exportBtn").addEventListener("click", () => {
  const dados = items.map(i => ({ s:i.loja, c:i.setor, n:i.nome, d:i.comprado ? 1 : 0, q:i.qtd }));
  abrirPainel("Cópia de segurança desta lista.", JSON.stringify(dados), true,
              [["Copiar", copiar], ["Fechar", fecharPainel, true]]);
});

$("importBtn").addEventListener("click", () => {
  abrirPainel("Cole a exportação (do app antigo ou deste). Entram os itens que faltam aqui; " +
              "o que estiver marcado lá também fica marcado aqui.",
              "", false, [["Importar", importar], ["Cancelar", fecharPainel, true]]);
  $("panelText").focus();
});

function importar(){
  let outros;
  try{
    const raw = JSON.parse($("panelText").value.trim());
    outros = (Array.isArray(raw) ? raw : raw.items || []).map(o => ({
      loja: o.s || o.store || o.loja, setor: o.c || o.cat || o.setor || "Mercearia",
      nome: o.n || o.name || o.nome, comprado: !!(o.d || o.done || o.comprado),
      qtd: Math.max(1, Math.min(99, Number(o.q || o.qty || o.qtd) || 1))
    })).filter(o => o.loja && o.nome);
  }catch{
    $("panelHelp").textContent = "Não consegui ler. Cole a exportação inteira, começando em [ e terminando em ].";
    return;
  }
  const chave = (l, n) => fold(l).trim() + "|" + fold(n).trim();
  const atuais = new Map(items.map(i => [chave(i.loja, i.nome), i]));
  let novos = 0, marcados = 0;
  outros.forEach(o => {
    const cur = atuais.get(chave(o.loja, o.nome));
    if(!cur){ criarItem(o); novos++; }
    else if(o.comprado && !cur.comprado){ alterar(cur.id, { comprado: true }); marcados++; }
  });
  render();
  abrirPainel(`Pronto: ${novos} item(ns) novo(s), ${marcados} marcação(ões) trazida(s).`,
              "", true, [["Fechar", fecharPainel, true]]);
}

$("logoutBtn").addEventListener("click", async () => {
  if(fila.length && !confirm(`Ainda há ${fila.length} alteração(ões) sem sincronizar. Sair mesmo assim?`)) return;
  try{ await sb.auth.signOut(); }catch{}
  Object.values(K).forEach(k => LS.set(k, null));
  location.reload();
});

// ---------------------------------------------------------------------------
// Login e escolha da lista
// ---------------------------------------------------------------------------
async function entrarGoogle(){
  erro("loginErr", "");
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: location.origin + location.pathname }
  });
  if(error) erro("loginErr", "Não deu pra abrir o login: " + error.message);
}
$("loginBtn").addEventListener("click", entrarGoogle);

function primeiroNome(u){
  const m = u?.user_metadata || {};
  return (m.full_name || m.name || u?.email || "").split(/[ @]/)[0];
}

async function carregarLista(preferida){
  const { data, error } = await sb.from("listas").select("id,nome,convite").order("criada_em");
  if(error) return;                                  // offline: segue com o cache
  const l = data.find(x => x.id === preferida) || data.find(x => x.id === lista?.id) || data[0] || null;
  if(l?.id !== lista?.id){ items = []; salvarItens(); }
  lista = l;
  LS.set(K.lista, lista);
}

async function aposLogin(){
  if(iniciado) return;
  iniciado = true;
  meuNome = primeiroNome(user);

  let preferida = null;
  const convite = LS.get(K.convite, null);
  if(convite && navigator.onLine){
    const { data, error } = await sb.rpc("entrar_na_lista", { p_codigo: convite });
    LS.set(K.convite, null);
    if(error) erro("listaErr", "Convite inválido ou expirado.");
    else preferida = data;
  }

  if(navigator.onLine) await carregarLista(preferida);

  if(!lista){ mostrar("lista"); return; }
  mostrar("app");
  render();
  conectarRealtime();
  enviar();
  baixarTudo();
}

$("criarBtn").addEventListener("click", async () => {
  erro("listaErr", "");
  const nome = $("novaNome").value.trim() || "Casa";
  const { data, error } = await sb.rpc("criar_lista", { p_nome: nome });
  if(error){ erro("listaErr", "Não deu pra criar: " + error.message); return; }
  iniciado = false;
  await carregarLista(data);
  aposLogin();
});

$("entrarBtn").addEventListener("click", () => {
  const c = $("codigo").value.trim();
  if(!c) return;
  LS.set(K.convite, c);
  iniciado = false;
  aposLogin();
});

// ---------------------------------------------------------------------------
// Início
// ---------------------------------------------------------------------------
addEventListener("online",  () => { mostrarStatus(); enviar(); baixarTudo(); });
addEventListener("offline", mostrarStatus);
document.addEventListener("visibilitychange", () => {
  if(document.visibilityState === "visible"){ enviar(); baixarTudo(); }
});
setInterval(() => { if(fila.length) enviar(); }, 15000);

(async function iniciar(){
  // convite vindo pelo link: guarda antes de o login do Google limpar a URL
  const conv = new URLSearchParams(location.search).get("convite");
  if(conv){
    LS.set(K.convite, conv);
    history.replaceState(null, "", location.pathname);
  }

  // abre na hora com o que está salvo no aparelho
  if(lista){ mostrar("app"); render(); }

  const { data: { session } } = await sb.auth.getSession();
  user = session?.user || null;

  sb.auth.onAuthStateChange((evento, s) => {
    user = s?.user || null;
    // setTimeout: o Supabase pede pra não chamar a API dentro deste callback
    if(evento === "SIGNED_IN") setTimeout(aposLogin, 0);
    if(evento === "SIGNED_OUT"){ iniciado = false; mostrarStatus(); }
  });

  if(user){ aposLogin(); return; }
  if(!lista){
    if(LS.get(K.convite, null)) $("loginMsg").textContent = "Você foi convidado pra uma lista. Entre com o Google pra participar.";
    mostrar("login");
  }else{
    mostrarStatus();
  }
})();

// Topo fixo: o bloco de filtros/adicionar/buscar fica preso; o cabeçalho
// (nome do app) só aparece com a tela no topo.
(() => {
  const cab = document.querySelector("header");
  const raiz = document.documentElement;
  let ticking = false;
  const ajustar = oculto => {
    cab.classList.toggle("oculto", oculto);
    raiz.style.setProperty("--topo", oculto ? "0px" : cab.offsetHeight + 8 + "px");
  };
  ajustar(false);
  window.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ajustar(window.scrollY > 2);
      ticking = false;
    });
  }, {passive: true});
  new ResizeObserver(() => ajustar(cab.classList.contains("oculto"))).observe(cab);
})();
