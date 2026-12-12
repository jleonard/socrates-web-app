-- Recorded clips registry (docs/plans/recorded-clips.md, phase 1).
-- One row per clip file in a Dropbox `clips/` folder, written by
-- app/utils/ragIngest/clip.server.ts at ingest. Server-only: RLS on with no
-- policies, so only the service role reads and writes it.

create table if not exists public.clips (
  clip_id text primary key,
  kind text not null default 'story',
  status text not null default 'generating', -- generating | ready | error
  error text,

  -- where it belongs (inherited from folder metadata.json)
  place_id text,
  exhibition_id text,
  object_id text,

  -- as written, in the venue's content language
  source_language text not null default 'en',
  title text,
  teaser text,
  text text not null,
  content_hash text not null,

  -- per TTS language: { "en": { "title", "teaser", "text", "url", "s3_key",
  --   "duration_s", "voice_id", "hash" }, "es": { ... } }
  languages jsonb not null default '{}'::jsonb,

  dropbox_file_id text,
  dropbox_path text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists clips_place_id_idx on public.clips (place_id);
create index if not exists clips_exhibition_id_idx on public.clips (exhibition_id);
create index if not exists clips_dropbox_path_idx on public.clips (dropbox_path);

alter table public.clips enable row level security;
