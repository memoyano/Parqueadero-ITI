BEGIN;

-- Conserva el historial de cambios de puesto realizados por administración.
CREATE TABLE IF NOT EXISTS reubicaciones_estacionamiento (
    id_reubicacion BIGSERIAL PRIMARY KEY,
    id_registro INTEGER NOT NULL
        REFERENCES registros_estacionamiento(id_registro),
    id_puesto_anterior INTEGER NOT NULL
        REFERENCES puestos(id_puesto),
    id_puesto_nuevo INTEGER NOT NULL
        REFERENCES puestos(id_puesto),
    id_administrador INTEGER NOT NULL
        REFERENCES usuarios(id_usuario),
    fecha_reubicacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ck_reubicacion_puestos_distintos
        CHECK (id_puesto_anterior <> id_puesto_nuevo)
);

CREATE INDEX IF NOT EXISTS ix_reubicaciones_registro_fecha
    ON reubicaciones_estacionamiento (id_registro, fecha_reubicacion DESC);

COMMIT;
