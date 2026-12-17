BEGIN;

-- No reservations remain active. Remove their history and legacy expiry routine.
UPDATE puestos
SET estado = 'disponible'
WHERE estado = 'reservado';

DROP FUNCTION IF EXISTS vencer_reservas();
DROP TABLE IF EXISTS reservas CASCADE;

ALTER TABLE puestos
    DROP CONSTRAINT IF EXISTS puestos_estado_check,
    DROP CONSTRAINT IF EXISTS ck_puestos_estado;

ALTER TABLE puestos
    ADD CONSTRAINT ck_puestos_estado
    CHECK (estado IN ('disponible', 'ocupado', 'inhabilitado'));

COMMIT;
