-- =====================================================================
-- Lista de compras compartilhada — schema + RLS
-- Rodar no SQL Editor do Supabase, de cima pra baixo.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Tabelas
-- ---------------------------------------------------------------------

create table listas (
  id          uuid primary key default gen_random_uuid(),
  nome        text not null,
  criada_por  uuid not null references auth.users(id) on delete cascade,
  criada_em   timestamptz not null default now()
);

create table lista_membros (
  lista_id    uuid not null references listas(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  papel       text not null default 'editor' check (papel in ('dono','editor')),
  entrou_em   timestamptz not null default now(),
  primary key (lista_id, user_id)
);

create table itens (
  id             uuid primary key default gen_random_uuid(),
  lista_id       uuid not null references listas(id) on delete cascade,
  nome           text not null,
  loja           text not null,
  setor          text not null,
  qtd            int  not null default 1 check (qtd between 1 and 99),
  comprado       boolean not null default false,
  comprado_por   uuid references auth.users(id) on delete set null,
  criado_em      timestamptz not null default now(),
  atualizado_em  timestamptz not null default now()
);

create index on itens (lista_id, setor);
create index on lista_membros (user_id);

-- ---------------------------------------------------------------------
-- 2. Função de pertencimento
--
-- Por que uma função em vez de um EXISTS dentro da policy: a policy de
-- lista_membros consultando lista_membros gera recursão infinita e o
-- Postgres derruba a query. SECURITY DEFINER faz a função rodar fora do
-- RLS e corta o ciclo. O search_path fixo é obrigatório aqui — sem ele,
-- quem chama pode apontar o nome da tabela pra outro schema.
-- ---------------------------------------------------------------------

create or replace function e_membro(p_lista uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from lista_membros
    where lista_id = p_lista and user_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------------
-- 3. RLS
-- Ligar o RLS bloqueia tudo por padrão; o que passa é só o das policies.
-- ---------------------------------------------------------------------

alter table listas        enable row level security;
alter table lista_membros enable row level security;
alter table itens         enable row level security;

-- listas ---------------------------------------------------------------
create policy "ver listas que participo"
  on listas for select
  using (e_membro(id));

create policy "criar lista pra si"
  on listas for insert
  with check (criada_por = auth.uid());

create policy "dono edita a lista"
  on listas for update
  using (criada_por = auth.uid());

create policy "dono apaga a lista"
  on listas for delete
  using (criada_por = auth.uid());

-- lista_membros --------------------------------------------------------
create policy "ver quem participa junto comigo"
  on lista_membros for select
  using (e_membro(lista_id));

create policy "dono convida"
  on lista_membros for insert
  with check (
    exists (select 1 from listas
            where id = lista_id and criada_por = auth.uid())
  );

create policy "dono remove, ou saio sozinho"
  on lista_membros for delete
  using (
    user_id = auth.uid()
    or exists (select 1 from listas
               where id = lista_id and criada_por = auth.uid())
  );

-- itens ----------------------------------------------------------------
-- Quem é membro faz tudo com os itens: marcar, renomear, mudar qtd.
create policy "membro lê itens"
  on itens for select using (e_membro(lista_id));

create policy "membro cria itens"
  on itens for insert with check (e_membro(lista_id));

create policy "membro edita itens"
  on itens for update using (e_membro(lista_id)) with check (e_membro(lista_id));

create policy "membro apaga itens"
  on itens for delete using (e_membro(lista_id));

-- ---------------------------------------------------------------------
-- 4. Automatismos
-- ---------------------------------------------------------------------

-- Quem cria a lista vira dono na hora. Sem isso, o próprio criador não
-- enxerga a lista que acabou de criar (não é membro ainda).
create or replace function ao_criar_lista()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into lista_membros (lista_id, user_id, papel)
  values (new.id, new.criada_por, 'dono');
  return new;
end;
$$;

create trigger trg_ao_criar_lista
  after insert on listas
  for each row execute function ao_criar_lista();

-- Carimba quem marcou e quando, no banco, sem depender do front.
create or replace function ao_mexer_no_item()
returns trigger
language plpgsql
as $$
begin
  new.atualizado_em := now();
  if new.comprado is distinct from old.comprado then
    new.comprado_por := case when new.comprado then auth.uid() else null end;
  end if;
  return new;
end;
$$;

create trigger trg_ao_mexer_no_item
  before update on itens
  for each row execute function ao_mexer_no_item();

-- ---------------------------------------------------------------------
-- 5. Realtime
-- REPLICA IDENTITY FULL manda a linha antiga junto no evento — necessário
-- pro cliente saber o que mudou em vez de recarregar a lista toda.
-- ---------------------------------------------------------------------

alter table itens replica identity full;
alter publication supabase_realtime add table itens;

-- ---------------------------------------------------------------------
-- 6. Teste rápido (com você logado, no SQL Editor troque para o role
-- authenticated ou teste pelo app):
--
--   insert into listas (nome, criada_por) values ('Casa', auth.uid());
--   select * from listas;          -- deve trazer a lista
--   select * from lista_membros;   -- deve trazer você como 'dono'
--
-- Depois, com a segunda conta logada e sem convite, o select tem que
-- voltar vazio. Se voltar dado, tem policy larga demais.
-- ---------------------------------------------------------------------
