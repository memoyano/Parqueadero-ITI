BEGIN;

-- Persist each stall's floor and row-major location.
ALTER TABLE puestos
    ALTER COLUMN codigo TYPE VARCHAR(20),
    ADD COLUMN subsuelo SMALLINT,
    ADD COLUMN fila SMALLINT,
    ADD COLUMN posicion_fila SMALLINT;

UPDATE puestos
SET subsuelo = CASE codigo
        WHEN 'P001' THEN 1
        WHEN 'P002' THEN 1
        WHEN 'P003' THEN 2
        WHEN 'P004' THEN 2
        WHEN 'P005' THEN 3
    END,
    fila = 1,
    posicion_fila = CASE codigo
        WHEN 'P001' THEN 1
        WHEN 'P002' THEN 2
        WHEN 'P003' THEN 1
        WHEN 'P004' THEN 2
        WHEN 'P005' THEN 1
    END;

ALTER TABLE puestos
    ALTER COLUMN subsuelo SET NOT NULL,
    ALTER COLUMN fila SET NOT NULL,
    ALTER COLUMN posicion_fila SET NOT NULL,
    ADD CONSTRAINT ck_puestos_subsuelo CHECK (subsuelo > 0),
    ADD CONSTRAINT ck_puestos_fila CHECK (fila > 0),
    ADD CONSTRAINT ck_puestos_posicion CHECK (posicion_fila > 0);

CREATE UNIQUE INDEX uq_puestos_ubicacion
    ON puestos (subsuelo, fila, posicion_fila);

CREATE TABLE configuracion_filas (
    subsuelo SMALLINT NOT NULL CHECK (subsuelo > 0),
    fila SMALLINT NOT NULL CHECK (fila > 0),
    capacidad SMALLINT NOT NULL CHECK (capacidad > 0),
    PRIMARY KEY (subsuelo, fila)
);

INSERT INTO configuracion_filas (subsuelo, fila, capacidad)
VALUES (1, 1, 3), (2, 1, 3), (3, 1, 3);

-- A parking record can belong to an employee or to a one-time visitor.
ALTER TABLE registros_estacionamiento
    ALTER COLUMN id_usuario DROP NOT NULL,
    ADD COLUMN nombre_visitante VARCHAR(150),
    ADD COLUMN entrada_registrada_por INTEGER REFERENCES usuarios(id_usuario),
    ADD COLUMN codigo_puesto_snapshot VARCHAR(20),
    ADD COLUMN subsuelo_snapshot SMALLINT,
    ADD COLUMN fila_snapshot SMALLINT,
    ADD COLUMN posicion_fila_snapshot SMALLINT,
    ADD CONSTRAINT ck_registro_empleado_o_visitante CHECK (
        (id_usuario IS NOT NULL AND nombre_visitante IS NULL)
        OR (
            id_usuario IS NULL
            AND NULLIF(BTRIM(nombre_visitante), '') IS NOT NULL
            AND entrada_registrada_por IS NOT NULL
        )
    );

UPDATE registros_estacionamiento r
SET codigo_puesto_snapshot = p.codigo,
    subsuelo_snapshot = p.subsuelo,
    fila_snapshot = p.fila,
    posicion_fila_snapshot = p.posicion_fila
FROM puestos p
WHERE p.id_puesto = r.id_puesto;

COMMIT;
