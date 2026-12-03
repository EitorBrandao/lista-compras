-- =====================================================================
-- Rodar DEPOIS do 01-schema.sql, no SQL Editor do Supabase.
-- Adiciona: código de convite, carimbo com nome de quem marcou,
-- e carimbo também em itens criados já marcados (modo offline).
-- =====================================================================

-- 1. Código de convite por lista -----------------------------------------
alter table listas
  add column if not exists convite text not null unique
  default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);

-- Entrar numa lista pelo código. SECURITY DEFINER porque quem chama ainda
-- não é membro e, pelo RLS, nem enxerga a lista.
create or replace function entrar_na_lista(p_codigo text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare v_lista uuid;
begin
  if auth.uid() is null then
    raise exception 'não autenticado';
  end if;

  select id into v_lista from listas where convite = p_codigo;
  if v_lista is null then
    raise exception 'convite inválido';
  end if;

  insert into lista_membros (lista_id, user_id, papel)
  values (v_lista, auth.uid(), 'editor')
  on conflict do nothing;

  return v_lista;
end;
$$;

revoke all on function entrar_na_lista(text) from public, anon;
grant execute on function entrar_na_lista(text) to authenticated;

-- Criar lista por função, não por insert direto: com insert().select() o
-- Postgres avalia a policy de leitura antes do trigger que te torna membro,
-- e a criação falha com erro de RLS.
create or replace function criar_lista(p_nome text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare v_lista uuid;
begin
  if auth.uid() is null then
    raise exception 'não autenticado';
  end if;
  insert into listas (nome, criada_por) values (p_nome, auth.uid())
  returning id into v_lista;   -- o trigger ao_criar_lista já te põe como dono
  return v_lista;
end;
$$;

revoke all on function criar_lista(text) from public, anon;
grant execute on function criar_lista(text) to authenticated;

-- 2. Nome de quem marcou -------------------------------------------------
alter table itens add column if not exists comprado_por_nome text;

-- Substitui o trigger do 01: agora roda em INSERT também, porque offline
-- dá pra criar um item já marcado e ele só chega ao banco depois.
create or replace function ao_mexer_no_item()
returns trigger
language plpgsql
as $$
declare
  v_nome text := coalesce(
    auth.jwt() -> 'user_metadata' ->> 'full_name',
    auth.jwt() -> 'user_metadata' ->> 'name',
    auth.jwt() ->> 'email'
  );
begin
  if tg_op = 'INSERT' then
    if new.comprado then
      new.comprado_por := auth.uid();
      new.comprado_por_nome := v_nome;
    else
      new.comprado_por := null;
      new.comprado_por_nome := null;
    end if;
    return new;
  end if;

  new.atualizado_em := now();
  if new.comprado is distinct from old.comprado then
    new.comprado_por      := case when new.comprado then auth.uid() else null end;
    new.comprado_por_nome := case when new.comprado then v_nome     else null end;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_ao_mexer_no_item on itens;
create trigger trg_ao_mexer_no_item
  before insert or update on itens
  for each row execute function ao_mexer_no_item();
