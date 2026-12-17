-- Datos personales estructurados de empleados del parqueadero.
-- La cuenta administradora existente puede conservar estos campos vacios.
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS primer_nombre VARCHAR(100);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS segundo_nombre VARCHAR(100);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS primer_apellido VARCHAR(100);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS segundo_apellido VARCHAR(100);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS cargo VARCHAR(150);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS telefono VARCHAR(30);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS placa VARCHAR(20);

ALTER TABLE usuarios DROP CONSTRAINT IF EXISTS usuarios_empleado_datos_completos;
ALTER TABLE usuarios
ADD CONSTRAINT usuarios_empleado_datos_completos
CHECK (
    rol <> 'empleado'
    OR (
        NULLIF(BTRIM(primer_nombre), '') IS NOT NULL
        AND NULLIF(BTRIM(segundo_nombre), '') IS NOT NULL
        AND NULLIF(BTRIM(primer_apellido), '') IS NOT NULL
        AND NULLIF(BTRIM(segundo_apellido), '') IS NOT NULL
        AND NULLIF(BTRIM(cargo), '') IS NOT NULL
        AND NULLIF(BTRIM(telefono), '') IS NOT NULL
        AND NULLIF(BTRIM(placa), '') IS NOT NULL
    )
);
