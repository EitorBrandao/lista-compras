-- Ordem manual dos itens dentro de cada loja/setor (compartilhada entre os membros).
-- Nula = sem ordem manual: o app ordena por nome. Rode depois do 02.
alter table public.itens add column if not exists ordem integer;
