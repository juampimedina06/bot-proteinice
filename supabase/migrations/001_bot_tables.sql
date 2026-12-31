-- Bot conversations & message history on the shared Protenice Supabase database.
-- Review this SQL before applying to the hosted Supabase project.

create table if not exists public.bot_conversations (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('whatsapp', 'instagram')),
  external_id text not null,
  phone text,
  customer_name text,
  mode text not null default 'bot' check (mode in ('bot', 'human')),
  handoff_reason text,
  last_user_message_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (channel, external_id)
);

create index if not exists bot_conversations_phone_idx
  on public.bot_conversations (channel, phone);

create table if not exists public.bot_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.bot_conversations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant', 'system')),
  content text not null,
  external_message_id text,
  created_at timestamptz not null default now()
);

create index if not exists bot_messages_conversation_created_idx
  on public.bot_messages (conversation_id, created_at desc);

alter table public.bot_conversations enable row level security;
alter table public.bot_messages enable row level security;

revoke all on public.bot_conversations from public, anon, authenticated;
revoke all on public.bot_messages from public, anon, authenticated;

-- Active staff (seller panel) can inspect chats and pause/resume the bot.
grant select, update (mode, handoff_reason, updated_at) on public.bot_conversations to authenticated;
grant select on public.bot_messages to authenticated;

drop policy if exists bot_conversations_staff_select on public.bot_conversations;
create policy bot_conversations_staff_select
  on public.bot_conversations
  for select
  to authenticated
  using (public.is_staff());

drop policy if exists bot_conversations_staff_update on public.bot_conversations;
create policy bot_conversations_staff_update
  on public.bot_conversations
  for update
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

drop policy if exists bot_messages_staff_select on public.bot_messages;
create policy bot_messages_staff_select
  on public.bot_messages
  for select
  to authenticated
  using (public.is_staff());
