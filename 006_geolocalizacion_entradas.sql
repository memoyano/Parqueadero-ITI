BEGIN;

ALTER TABLE registros_estacionamiento
    ADD COLUMN IF NOT EXISTS latitud_entrada NUMERIC(9,6),
    ADD COLUMN IF NOT EXISTS longitud_entrada NUMERIC(9,6),
    ADD COLUMN IF NOT EXISTS precision_ubicacion_metros NUMERIC(7,2);

COMMIT;
