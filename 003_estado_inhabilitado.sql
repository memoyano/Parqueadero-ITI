BEGIN;

-- Administrators may mark an available parking space as temporarily unusable.
ALTER TABLE puestos
    DROP CONSTRAINT IF EXISTS puestos_estado_check,
    DROP CONSTRAINT IF EXISTS ck_puestos_estado;

ALTER TABLE puestos
    ADD CONSTRAINT ck_puestos_estado
    CHECK (estado IN ('disponible', 'reservado', 'ocupado', 'inhabilitado'));

COMMIT;
