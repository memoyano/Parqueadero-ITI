BEGIN;

ALTER TABLE registros_estacionamiento
    ADD COLUMN IF NOT EXISTS token_seguimiento_hash VARCHAR(64);

CREATE TABLE IF NOT EXISTS alertas_salida (
    id_alerta BIGSERIAL PRIMARY KEY,
    id_registro INTEGER NOT NULL REFERENCES registros_estacionamiento(id_registro),
    id_usuario INTEGER NOT NULL REFERENCES usuarios(id_usuario),
    detectada_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    respuesta_en TIMESTAMPTZ,
    respuesta VARCHAR(20),
    admin_notificada_en TIMESTAMPTZ,
    admin_verificada_en TIMESTAMPTZ,
    admin_verificada_por INTEGER REFERENCES usuarios(id_usuario),
    CONSTRAINT ck_alertas_salida_respuesta
        CHECK (respuesta IS NULL OR respuesta IN ('permanece', 'regreso', 'salida'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_alertas_salida_pendiente_registro
    ON alertas_salida (id_registro)
    WHERE respuesta_en IS NULL;

CREATE INDEX IF NOT EXISTS ix_alertas_salida_escalacion
    ON alertas_salida (detectada_en)
    WHERE respuesta_en IS NULL AND admin_notificada_en IS NULL;

CREATE INDEX IF NOT EXISTS ix_alertas_salida_admin_pendientes
    ON alertas_salida (admin_notificada_en)
    WHERE admin_notificada_en IS NOT NULL AND admin_verificada_en IS NULL;

CREATE TABLE IF NOT EXISTS dispositivos_notificacion (
    id_dispositivo BIGSERIAL PRIMARY KEY,
    id_usuario INTEGER NOT NULL REFERENCES usuarios(id_usuario),
    expo_push_token VARCHAR(255) NOT NULL UNIQUE,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMIT;
