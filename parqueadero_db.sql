
--TABLA DE USUARIOS
CREATE TABLE usuarios (
    id_usuario INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    nombre VARCHAR(100) NOT NULL,
    correo VARCHAR(150) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    rol VARCHAR(20) NOT NULL DEFAULT 'empleado'
        CHECK (rol IN ('empleado', 'administrador')),
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

--TABLA DE PUESTOS DE ESTACIONAMIENTO
CREATE TABLE puestos (
    id_puesto INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    codigo VARCHAR(10) NOT NULL UNIQUE,
    estado VARCHAR(20) NOT NULL DEFAULT 'disponible'
        CHECK (estado IN ('disponible', 'ocupado'))
);

--TABLA DE REGISTROS DE ESTACIONAMIENTO
CREATE TABLE registros_estacionamiento (
    id_registro INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    id_usuario INTEGER NOT NULL
        REFERENCES usuarios(id_usuario),
    id_puesto INTEGER NOT NULL
        REFERENCES puestos(id_puesto),
    fecha_entrada TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fecha_salida TIMESTAMPTZ,
    latitud_entrada NUMERIC(9,6),
    longitud_entrada NUMERIC(9,6),
    precision_ubicacion_metros NUMERIC(7,2),
    salida_registrada_por INTEGER
        REFERENCES usuarios(id_usuario),
    CHECK (
        fecha_salida IS NULL
        OR fecha_salida >= fecha_entrada
    )
);

--EVITAR DOS ESTACIONAMIENTOS ACTIVOS POR USUARIO
CREATE UNIQUE INDEX uq_usuario_estacionamiento_activo
ON registros_estacionamiento (id_usuario)
WHERE fecha_salida IS NULL;

--EVITAR DOS VEHÍCULOS ACTIVOS EN EL MISMO PUESTO
CREATE UNIQUE INDEX uq_puesto_estacionamiento_activo
ON registros_estacionamiento (id_puesto)
WHERE fecha_salida IS NULL;

--ÍNDICE PARA BUSCAR REGISTROS POR FECHA DE ENTRADA
CREATE INDEX idx_registros_fecha_entrada
ON registros_estacionamiento (fecha_entrada);
