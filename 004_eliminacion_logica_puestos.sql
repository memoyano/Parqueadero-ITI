BEGIN;

-- Keep parking history and reservations linked to archived spaces while
-- allowing their old physical position to be reused in the active layout.
ALTER TABLE puestos
    ADD COLUMN activo BOOLEAN NOT NULL DEFAULT TRUE;

DROP INDEX IF EXISTS uq_puestos_ubicacion;

CREATE UNIQUE INDEX uq_puestos_ubicacion
    ON puestos (subsuelo, fila, posicion_fila)
    WHERE activo = TRUE;

COMMIT;
