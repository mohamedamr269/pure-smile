/*
# Create appointments table for dental clinic bookings

1. New Tables
- `appointments`
  - `id` (uuid, primary key)
  - `full_name` (text, not null) - patient's full name
  - `phone` (text, not null) - patient's phone number
  - `email` (text, nullable) - patient's email
  - `service` (text, not null) - selected dental service
  - `doctor` (text, not null) - selected doctor
  - `appointment_date` (date, not null) - preferred date
  - `appointment_time` (text, not null) - preferred time slot
  - `notes` (text, nullable) - additional notes
  - `status` (text, default 'pending') - booking status
  - `created_at` (timestamptz, default now())

2. Security
- Enable RLS on `appointments`.
- Allow anon + authenticated CRUD since this is a public booking form (no auth).
- SELECT, INSERT, UPDATE, DELETE all open to anon, authenticated.
*/

CREATE TABLE IF NOT EXISTS appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL,
  phone text NOT NULL,
  email text,
  service text NOT NULL,
  doctor text NOT NULL,
  appointment_date date NOT NULL,
  appointment_time text NOT NULL,
  notes text,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz DEFAULT now()
);

ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "anon_select_appointments" ON appointments;
CREATE POLICY "anon_select_appointments" ON appointments FOR SELECT
TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "anon_insert_appointments" ON appointments;
CREATE POLICY "anon_insert_appointments" ON appointments FOR INSERT
TO anon, authenticated WITH CHECK (true);

DROP POLICY IF EXISTS "anon_update_appointments" ON appointments;
CREATE POLICY "anon_update_appointments" ON appointments FOR UPDATE
TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "anon_delete_appointments" ON appointments;
CREATE POLICY "anon_delete_appointments" ON appointments FOR DELETE
TO anon, authenticated USING (true);
