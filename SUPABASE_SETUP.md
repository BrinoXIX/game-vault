# Savepoint cloud sync setup

The app is a static site, so GitHub Pages can host it but cannot store a shared library. Supabase provides sign-in and the cloud tables. The browser uses the public anon/publishable key with Row Level Security; do not put a Supabase `service_role` key in this project.

## 1. Create the tables

Create a Supabase project, open **SQL Editor**, and run:

```sql
create table if not exists public.game_library (
  user_id uuid not null references auth.users(id) on delete cascade,
  game_id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, game_id)
);

create table if not exists public.app_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  rawg_api_key text,
  updated_at timestamptz not null default now()
);

alter table public.game_library enable row level security;
alter table public.app_settings enable row level security;

create policy "Users manage their own games"
  on public.game_library for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users manage their own settings"
  on public.app_settings for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.game_library to authenticated;
grant select, insert, update, delete on public.app_settings to authenticated;

do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'game_library'
  ) then
    alter publication supabase_realtime add table public.game_library;
  end if;
end $$;
```

## 2. Connect the static app

In Supabase **Project Settings → API**, copy the Project URL and the anon/publishable key into `config.js`:

```js
window.SAVEPOINT_CONFIG = {
  supabaseUrl: 'https://YOUR_PROJECT.supabase.co',
  supabaseAnonKey: 'YOUR_PUBLIC_ANON_KEY'
};
```

These values are intended for a browser app. Never use the `service_role` key here or commit it to GitHub.

## 3. Set the hosted URL

Enable Email authentication in **Authentication → Providers**. In **Authentication → URL Configuration**, set the Site URL to the GitHub Pages URL and add that URL to the redirect allow list. For example: `https://YOUR_NAME.github.io/YOUR_REPOSITORY/`.

Upload the project to GitHub with `config.js`, enable GitHub Pages, and open the HTTPS Pages URL. Sign up on one device, then sign in with the same account on the other device. If email confirmation is enabled, confirm the account before signing in.

## Data migration and sync

On the first sign-in, existing games saved in that browser are merged into the cloud library. The RAWG key already saved in that browser is also copied to the account settings table, so it is available after signing in on another device. Library edits and removals sync live. Each device needs a one-time sign-in; the games themselves are shared by the account.
