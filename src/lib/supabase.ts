import { createClient } from '@supabase/supabase-js';

export const supabaseUrl = import.meta.env?.VITE_SUPABASE_URL;
export const supabaseAnonKey = import.meta.env?.VITE_SUPABASE_ANON_KEY;

// The public clinic demo can run without Supabase credentials. Forms show a
// demo confirmation locally until the backend is connected.
export const supabase = supabaseUrl && supabaseAnonKey
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null;
export const isDemoMode = !supabase;
