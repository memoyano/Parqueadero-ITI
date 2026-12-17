import os
import math
import re
import io
import zipfile
import xml.etree.ElementTree as ET
import hashlib
import hmac
import json
import secrets
import threading
import time
from urllib.request import Request, urlopen
from functools import wraps
from flask import Flask, jsonify, request, send_file
from werkzeug.security import generate_password_hash, check_password_hash
from database import obtener_conexion
from datetime import date, datetime, timezone
from psycopg.errors import UniqueViolation
from flask_jwt_extended import (
    JWTManager,
    create_access_token,
    jwt_required,
    get_jwt_identity,
    get_jwt,
)

app = Flask(__name__)




@app.after_request
def agregar_cabeceras_cors(respuesta):
    origen = request.headers.get("Origin")

    origenes_permitidos = {
        "http://localhost:8081",
        "http://127.0.0.1:8081",
        "http://localhost:8082",
        "http://127.0.0.1:8082",
    }
    origenes_configurados = {
        valor.strip().rstrip("/")
        for valor in os.getenv("CORS_ORIGINS", "").split(",")
        if valor.strip()
    }
    origen_local = bool(
        origen and re.fullmatch(r"https?://(?:localhost|127\.0\.0\.1):[0-9]{1,5}", origen)
    )

    if origen and (origen in origenes_permitidos or origen in origenes_configurados or origen_local):
        respuesta.headers["Access-Control-Allow-Origin"] = origen
        respuesta.headers["Vary"] = "Origin"
        respuesta.headers["Access-Control-Allow-Headers"] = (
            "Content-Type, Authorization, X-Monitor-Token"
        )
        respuesta.headers["Access-Control-Allow-Methods"] = (
            "GET, POST, PUT, PATCH, DELETE, OPTIONS"
        )

    return respuesta

app.config["JWT_SECRET_KEY"] = os.getenv("JWT_SECRET_KEY")

jwt = JWTManager(app)


# Minutos desde la primera detección: aviso inmediato y dos recordatorios para el empleado.
NOTIFICACIONES_USUARIO_MINUTOS = (0, 3, 6)
# Después del último aviso, este plazo habilita la escalación al administrador.
ALERTA_SALIDA_MINUTOS_ESCALACION = NOTIFICACIONES_USUARIO_MINUTOS[-1] + 3
# Frecuencia con la que el proceso del servidor busca alertas pendientes.
INTERVALO_ESCALADOR_SEGUNDOS = 5
EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send"


# Guarda solo la huella del token GPS temporal, no el valor que usa el teléfono.
def hash_token_seguimiento(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


# Envía una alerta push a los dispositivos de administración registrados en Expo.
def enviar_push_expo(tokens, titulo, cuerpo, datos=None):
    datos = datos or {}
    canal = datos.pop("_channel_id", "alertas-salida-admin")
    mensajes = [{
        "to": token,
        "sound": "default",
        "title": titulo,
        "body": cuerpo,
        "priority": "high",
        "channelId": canal,
        "data": datos,
    } for token in tokens]
    if not mensajes:
        return False
    try:
        solicitud = Request(EXPO_PUSH_URL, data=json.dumps(mensajes).encode("utf-8"),
                            headers={"Content-Type": "application/json", "Accept": "application/json"}, method="POST")
        with urlopen(solicitud, timeout=10) as respuesta:
            resultado = json.loads(respuesta.read().decode("utf-8"))
        return any(ticket.get("status") == "ok" for ticket in resultado.get("data", []))
    except Exception:
        app.logger.exception("No se pudo enviar la notificación push al administrador")
        return False


# Busca alertas vencidas sin respuesta y avisa al administrador.
def procesar_escalaciones_salida():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT a.id_alerta, a.id_registro, a.id_usuario, a.detectada_en,
                           COALESCE(u.nombre, 'Empleado'), p.codigo
                    FROM alertas_salida a
                    JOIN registros_estacionamiento r ON r.id_registro = a.id_registro
                    JOIN usuarios u ON u.id_usuario = a.id_usuario AND u.activo = TRUE
                    LEFT JOIN puestos p ON p.id_puesto = r.id_puesto
                    WHERE a.respuesta_en IS NULL AND a.admin_notificada_en IS NULL
                      AND a.admin_verificada_en IS NULL AND r.fecha_salida IS NULL
                      AND a.detectada_en <= CURRENT_TIMESTAMP - (%s * INTERVAL '1 minute')
                    ORDER BY a.detectada_en
                    LIMIT 25 FOR UPDATE OF a SKIP LOCKED;
                """, (ALERTA_SALIDA_MINUTOS_ESCALACION,))
                alertas = cursor.fetchall()
                if not alertas:
                    return
                cursor.execute("""
                    SELECT d.expo_push_token FROM dispositivos_notificacion d
                    JOIN usuarios u ON u.id_usuario=d.id_usuario
                    WHERE u.rol='administrador' AND u.activo=TRUE AND d.activo=TRUE;
                """)
                tokens = [fila[0] for fila in cursor.fetchall()]
                for alerta in alertas:
                    id_alerta, id_registro, id_usuario, detectada_en, nombre, puesto = alerta
                    contenido = f"{nombre} no ha confirmado su salida; verifica el puesto {puesto or ''}."
                    if enviar_push_expo(tokens, "Verificar salida del parqueadero", contenido,
                                        {"tipo": "alerta_salida", "id_alerta": id_alerta, "id_registro": id_registro}):
                        cursor.execute("UPDATE alertas_salida SET admin_notificada_en=CURRENT_TIMESTAMP WHERE id_alerta=%s AND respuesta_en IS NULL AND admin_notificada_en IS NULL", (id_alerta,))
    except Exception:
        app.logger.exception("Error al procesar escalaciones de salida")


# Mantiene la revisión automática de alertas mientras el proceso Flask siga activo.
def ejecutar_escalador_alertas_salida():
    while True:
        procesar_escalaciones_salida()
        time.sleep(INTERVALO_ESCALADOR_SEGUNDOS)


@jwt.token_in_blocklist_loader
def token_de_cuenta_inactiva(jwt_header, jwt_payload):
    try:
        id_usuario = int(jwt_payload.get("sub"))
        rol_token = jwt_payload.get("rol")
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute(
                    "SELECT rol, activo FROM usuarios WHERE id_usuario = %s",
                    (id_usuario,),
                )
                usuario = cursor.fetchone()
        return usuario is None or not usuario[1] or usuario[0] != rol_token
    except Exception:
        app.logger.exception("No se pudo validar el estado de la cuenta del token")
        return True


def rol_requerido(*roles_permitidos):
    def decorador(funcion):
        @wraps(funcion)
        @jwt_required()
        def envoltura(*args, **kwargs):
            claims = get_jwt()
            rol_usuario = claims.get("rol")

            if rol_usuario not in roles_permitidos:
                return (
                    jsonify(
                        {"error": "No tienes permisos para realizar esta operación"}
                    ),
                    403,
                )

            return funcion(*args, **kwargs)

        return envoltura

    return decorador


@app.route("/", methods=["GET"])
def home():
    return jsonify({"message": "Backend del Parqueadero", "estado": "OK"})


@app.route("/api/estado", methods=["GET"])
def status():
    return jsonify(
        {
            "project": "Parqueadero",
            "backend": "Flask",
            "estado": "OK",
            "version": "1.0.0",
        }
    )


# Convierte el número de fila a letras: 1=A, 2=B ... 26=Z, 27=AA.
def letra_fila(numero_fila):
    letras = ""
    while numero_fila > 0:
        numero_fila, resto = divmod(numero_fila - 1, 26)
        letras = chr(65 + resto) + letras
    return letras


# Forma el rótulo visible del puesto: subsuelo, fila alfabética y posición, por ejemplo S1-B5.
def codigo_visible_puesto(subsuelo, fila, posicion):
    return f"S{subsuelo}-{letra_fila(fila)}{posicion}"


# Consultar los puestos del parqueadero
@app.route("/api/puestos", methods=["GET"])
@jwt_required()
def get_puestos():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                # Consultar los puestos
                cursor.execute("""
                    SELECT id_puesto, codigo, estado, subsuelo, fila, posicion_fila
                    FROM puestos
                    WHERE activo = TRUE
                    ORDER BY subsuelo, fila, posicion_fila;
                """)
                filas = cursor.fetchall()

                puestos = [
                    {"id_puesto": fila[0], "codigo": codigo_visible_puesto(fila[3], fila[4], fila[5]), "estado": fila[2],
                     "subsuelo": fila[3], "fila": fila[4], "posicion_fila": fila[5]}
                    for fila in filas
                ]

        return jsonify(puestos), 200

    except Exception:
        app.logger.exception("Error al consultar los puestos")
        return jsonify({"error": "No se pudieron consultar los puestos"}), 500


# Consultar usuarios para la gestión administrativa
@app.route("/api/usuarios", methods=["GET"])
@rol_requerido("administrador")
def get_usuarios():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT id_usuario, nombre, correo, rol, activo,
                           primer_nombre, segundo_nombre,
                           primer_apellido, segundo_apellido,
                           cargo, telefono, placa
                    FROM usuarios
                    ORDER BY activo DESC, rol, nombre;
                """)
                filas = cursor.fetchall()
        return jsonify([{
            "id_usuario": f[0], "nombre": f[1], "correo": f[2],
            "rol": f[3], "activo": f[4],
            "primer_nombre": f[5], "segundo_nombre": f[6],
            "primer_apellido": f[7], "segundo_apellido": f[8],
            "cargo": f[9], "telefono": f[10], "placa": f[11],
        } for f in filas]), 200
    except Exception:
        app.logger.exception("Error al consultar los usuarios")
        return jsonify({"error": "No se pudieron consultar los usuarios"}), 500


# Consultar empleados activos y su estacionamiento vigente para el administrador
@app.route("/api/usuarios/empleados-activos", methods=["GET"])
@rol_requerido("administrador")
def get_empleados_activos():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT
                        u.id_usuario,
                        u.nombre,
                        u.correo,
                        estacionamiento.id_registro,
                        estacionamiento.id_puesto,
                        p.codigo, p.subsuelo, p.fila, p.posicion_fila
                    FROM usuarios u
                    LEFT JOIN LATERAL (
                        SELECT id_registro, id_puesto
                        FROM registros_estacionamiento
                        WHERE id_usuario = u.id_usuario
                          AND fecha_salida IS NULL
                        ORDER BY fecha_entrada DESC
                        LIMIT 1
                    ) estacionamiento ON TRUE
                    LEFT JOIN puestos p
                        ON p.id_puesto = estacionamiento.id_puesto
                    WHERE u.rol = 'empleado'
                      AND u.activo = TRUE
                    ORDER BY u.nombre;
                """)
                filas = cursor.fetchall()

        return jsonify([
            {
                "id_usuario": fila[0],
                "nombre": fila[1],
                "correo": fila[2],
                "tiene_estacionamiento_activo": fila[3] is not None,
                "id_registro": fila[3],
                "id_puesto": fila[4],
                "codigo_puesto": codigo_visible_puesto(fila[6], fila[7], fila[8]) if fila[6] is not None else None,
            }
            for fila in filas
        ]), 200
    except Exception:
        app.logger.exception("Error al consultar empleados activos")
        return jsonify({"error": "No se pudieron consultar los empleados"}), 500

# Registrar un nuevo empleado (solo el administrador)
@app.route("/api/usuarios", methods=["POST"])
@rol_requerido("administrador")
def create_usuario():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400

    campos_nombre = (
        "primer_nombre", "segundo_nombre", "primer_apellido", "segundo_apellido"
    )
    partes_nombre = [data.get(campo) for campo in campos_nombre]
    correo = data.get("correo")
    placa = data.get("placa")
    password = data.get("password")
    if not all(isinstance(valor, str) and valor.strip() for valor in partes_nombre):
        return jsonify({"error": "Completa los dos nombres y los dos apellidos"}), 400
    if not isinstance(correo, str) or not correo.strip() or "@" not in correo:
        return jsonify({"error": "Ingresa un correo válido"}), 400
    if not isinstance(placa, str) or not placa.strip():
        return jsonify({"error": "La placa es obligatoria"}), 400
    if not isinstance(password, str) or not password.strip():
        return jsonify({"error": "La contraseña inicial es obligatoria"}), 400
    cargo = data.get("cargo")
    telefono = data.get("telefono")
    if not isinstance(cargo, str) or not cargo.strip():
        return jsonify({"error": "El cargo es obligatorio"}), 400
    if not isinstance(telefono, str) or not telefono.strip():
        return jsonify({"error": "El teléfono es obligatorio"}), 400

    nombres = [valor.strip() for valor in partes_nombre]
    nombre = " ".join(nombres)
    correo = correo.strip().lower()
    placa = placa.strip().upper()
    cargo = cargo.strip()
    telefono = telefono.strip()
    password_hash = generate_password_hash(password)

    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    INSERT INTO usuarios
                        (nombre, primer_nombre, segundo_nombre,
                         primer_apellido, segundo_apellido, cargo, telefono,
                         placa, correo, password_hash, rol)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'empleado')
                    RETURNING id_usuario;
                """, (nombre, *nombres, cargo, telefono, placa, correo, password_hash))
                id_usuario = cursor.fetchone()[0]
                conexion.commit()
        return jsonify({
            "message": "Empleado creado exitosamente",
            "id_usuario": id_usuario,
            "nombre": nombre,
            "correo": correo,
            "rol": "empleado",
            "placa": placa,
        }), 201
    except UniqueViolation:
        return jsonify({"error": "Ya existe una cuenta con ese correo"}), 409
    except Exception:
        app.logger.exception("Error al crear un empleado")
        return jsonify({"error": "No se pudo crear el empleado. Verifica los datos e inténtalo nuevamente."}), 500


# Actualiza los datos obligatorios de un empleado; la contraseña solo cambia si se envía una nueva.
@app.route("/api/usuarios/<int:id_usuario>", methods=["PUT"])
@rol_requerido("administrador")
def actualizar_usuario(id_usuario):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400
    campos = ("primer_nombre", "segundo_nombre", "primer_apellido", "segundo_apellido", "cargo", "correo", "telefono", "placa")
    valores = [data.get(campo) for campo in campos]
    if not all(isinstance(valor, str) and valor.strip() for valor in valores):
        return jsonify({"error": "Todos los datos del empleado son obligatorios"}), 400
    primer_nombre, segundo_nombre, primer_apellido, segundo_apellido, cargo, correo, telefono, placa = [valor.strip() for valor in valores]
    correo = correo.lower()
    if "@" not in correo:
        return jsonify({"error": "Ingresa un correo válido"}), 400
    password = data.get("password")
    if password is not None and (not isinstance(password, str) or not password.strip()):
        return jsonify({"error": "Si cambias la contraseña, escribe una nueva válida"}), 400
    password_hash = generate_password_hash(password) if isinstance(password, str) else None
    nombre = " ".join((primer_nombre, segundo_nombre, primer_apellido, segundo_apellido))
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    UPDATE usuarios SET nombre=%s, primer_nombre=%s, segundo_nombre=%s,
                        primer_apellido=%s, segundo_apellido=%s, cargo=%s, correo=%s,
                        telefono=%s, placa=%s, password_hash=COALESCE(%s, password_hash)
                    WHERE id_usuario=%s AND rol='empleado'
                    RETURNING id_usuario, nombre, correo, placa;
                """, (nombre, primer_nombre, segundo_nombre, primer_apellido, segundo_apellido,
                      cargo, correo, telefono, placa.upper(), password_hash, id_usuario))
                usuario = cursor.fetchone()
                if usuario is None:
                    return jsonify({"error": "No existe un empleado con ese identificador"}), 404
                conexion.commit()
        return jsonify({"message": "Datos del empleado actualizados", "id_usuario": usuario[0],
                        "nombre": usuario[1], "correo": usuario[2], "placa": usuario[3]}), 200
    except UniqueViolation:
        return jsonify({"error": "Ya existe una cuenta con ese correo o placa"}), 409
    except Exception:
        app.logger.exception("Error al actualizar un empleado")
        return jsonify({"error": "No se pudo actualizar el empleado"}), 500


@app.route("/api/usuarios/<int:id_usuario>/transferir-administracion", methods=["POST"])
@app.route("/api/usuarios/<int:id_usuario>/designar-administrador", methods=["POST"])
@rol_requerido("administrador")
def designar_administrador(id_usuario):
    try:
        id_administrador_actual = int(get_jwt_identity())
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT id_usuario FROM usuarios
                    WHERE id_usuario = %s AND rol = 'administrador' AND activo = TRUE
                    FOR UPDATE;
                """, (id_administrador_actual,))
                administrador = cursor.fetchone()
                if not administrador:
                    return jsonify({"error": "La cuenta administradora actual ya no está activa"}), 403
                if id_usuario == id_administrador_actual:
                    return jsonify({"error": "Esta cuenta ya tiene permisos de administrador"}), 400
                cursor.execute("""
                    SELECT nombre FROM usuarios
                    WHERE id_usuario = %s AND rol = 'empleado' AND activo = TRUE
                    FOR UPDATE;
                """, (id_usuario,))
                nuevo_administrador = cursor.fetchone()
                if not nuevo_administrador:
                    return jsonify({"error": "El empleado no existe o no está activo"}), 404
                cursor.execute("""
                    SELECT id_registro FROM registros_estacionamiento
                    WHERE id_usuario = %s AND fecha_salida IS NULL
                    LIMIT 1 FOR UPDATE;
                """, (id_usuario,))
                if cursor.fetchone():
                    return jsonify({"error": "Registra primero la salida activa del empleado antes de designarlo administrador"}), 409
                cursor.execute("UPDATE usuarios SET rol = 'administrador' WHERE id_usuario = %s", (id_usuario,))
                conexion.commit()
        return jsonify({
            "message": "Nuevo administrador designado. Las demás cuentas administradoras siguen activas.",
            "nuevo_administrador": nuevo_administrador[0],
        }), 200
    except Exception:
        app.logger.exception("Error al designar un administrador")
        return jsonify({"error": "No se pudo designar al administrador"}), 500


# Iniciar sesión
# Comprueba credenciales activas y entrega el JWT para las solicitudes protegidas.
@app.route("/api/login", methods=["POST"])
def login():
    data = request.get_json(silent=True)

    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400

    correo = data.get("correo")
    contraseña = data.get("password")

    # Validar los campos obligatorios
    if not all(
        isinstance(valor, str) and valor.strip() for valor in (correo, contraseña)
    ):
        return jsonify({"error": "Correo y contraseña son obligatorios"}), 400

    correo = correo.strip().lower()

    # Buscar el usuario en PostgreSQL
    with obtener_conexion() as conexion:
        with conexion.cursor() as cursor:
            cursor.execute(
                """
                SELECT id_usuario, nombre, correo,
                       password_hash, rol, activo
                FROM usuarios
                WHERE correo = %s;
            """,
                (correo,),
            )

            usuario = cursor.fetchone()

    if not usuario:
        return jsonify({"error": "Credenciales inválidas"}), 401

    id_usuario, nombre, correo, password_hash, rol, activo = usuario

    if not check_password_hash(password_hash, contraseña):
        return jsonify({"error": "Credenciales inválidas"}), 401

    if not activo:
        return jsonify({"error": "La cuenta está inactiva"}), 403

    # Generar el token de acceso
    access_token = create_access_token(
        identity=str(id_usuario), additional_claims={"rol": rol}
    )

    return (
        jsonify(
            {
                "message": "Inicio de sesión exitoso",
                "id_usuario": id_usuario,
                "nombre": nombre,
                "correo": correo,
                "rol": rol,
                "access_token": access_token,
            }
        ),
        200,

        
    )



# Consultar los espacios administrativos ocupados, incluidos visitantes.
@app.route("/api/estacionamiento/activos", methods=["GET"])
@rol_requerido("administrador")
def get_estacionamientos_activos():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT r.id_registro, r.id_usuario,
                           COALESCE(u.nombre, r.nombre_visitante),
                            r.id_puesto, p.codigo, p.subsuelo, p.fila,
                            p.posicion_fila, r.fecha_entrada
                    FROM registros_estacionamiento r
                    LEFT JOIN usuarios u ON u.id_usuario = r.id_usuario
                    JOIN puestos p ON p.id_puesto = r.id_puesto
                    WHERE r.fecha_salida IS NULL
                    ORDER BY p.subsuelo, p.fila, p.posicion_fila;
                """)
                filas = cursor.fetchall()
        return jsonify([{
            "id_registro": f[0], "id_usuario": f[1], "nombre": f[2],
            "tipo": "empleado" if f[1] is not None else "visitante",
            "id_puesto": f[3], "codigo_puesto": codigo_visible_puesto(f[5], f[6], f[7]), "subsuelo": f[5],
            "fila": f[6], "fecha_entrada": f[8].isoformat()
        } for f in filas]), 200
    except Exception:
        app.logger.exception("Error al consultar estacionamientos activos")
        return jsonify({"error": "No se pudieron consultar las entradas activas"}), 500


# Reubicar una entrada activa sin cerrar el registro ni alterar su hora de entrada.
@app.route("/api/estacionamiento/reubicar", methods=["POST"])
@rol_requerido("administrador")
def reubicar_estacionamiento():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400

    id_registro = data.get("id_registro")
    id_puesto_nuevo = data.get("id_puesto_nuevo")
    if any(not isinstance(valor, int) or isinstance(valor, bool) or valor <= 0
           for valor in (id_registro, id_puesto_nuevo)):
        return jsonify({"error": "Los identificadores deben ser enteros positivos"}), 400

    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT id_puesto, fecha_entrada
                    FROM registros_estacionamiento
                    WHERE id_registro=%s AND fecha_salida IS NULL
                    FOR UPDATE;
                """, (id_registro,))
                registro = cursor.fetchone()
                if registro is None:
                    return jsonify({"error": "La entrada ya no está activa"}), 404
                id_puesto_anterior = registro[0]
                if id_puesto_anterior == id_puesto_nuevo:
                    return jsonify({"error": "La entrada ya ocupa ese puesto"}), 409

                ids_puestos = sorted((id_puesto_anterior, id_puesto_nuevo))
                cursor.execute("""
                    SELECT id_puesto, codigo, estado, activo, subsuelo, fila, posicion_fila
                    FROM puestos
                    WHERE id_puesto = ANY(%s)
                    ORDER BY id_puesto
                    FOR UPDATE;
                """, (ids_puestos,))
                puestos_bloqueados = {fila[0]: fila for fila in cursor.fetchall()}
                anterior = puestos_bloqueados.get(id_puesto_anterior)
                nuevo = puestos_bloqueados.get(id_puesto_nuevo)
                if anterior is None or nuevo is None or not nuevo[3]:
                    return jsonify({"error": "El puesto seleccionado no existe o está inhabilitado"}), 404
                if nuevo[2] != "disponible":
                    return jsonify({"error": "El puesto seleccionado ya no está disponible"}), 409

                cursor.execute("""
                    UPDATE registros_estacionamiento
                    SET id_puesto=%s
                    WHERE id_registro=%s AND fecha_salida IS NULL;
                """, (id_puesto_nuevo, id_registro))
                cursor.execute("UPDATE puestos SET estado='disponible' WHERE id_puesto=%s;", (id_puesto_anterior,))
                cursor.execute("UPDATE puestos SET estado='ocupado' WHERE id_puesto=%s;", (id_puesto_nuevo,))
                cursor.execute("""
                    INSERT INTO reubicaciones_estacionamiento
                        (id_registro, id_puesto_anterior, id_puesto_nuevo, id_administrador)
                    VALUES (%s, %s, %s, %s);
                """, (id_registro, id_puesto_anterior, id_puesto_nuevo, int(get_jwt_identity())))

        return jsonify({
            "mensaje": "Estacionamiento reubicado correctamente",
            "id_registro": id_registro,
            "id_puesto_anterior": id_puesto_anterior,
            "id_puesto": id_puesto_nuevo,
            "codigo_puesto": codigo_visible_puesto(nuevo[4], nuevo[5], nuevo[6]),
            "subsuelo": nuevo[4],
            "fila": nuevo[5],
            "fecha_entrada": registro[1].isoformat(),
        }), 200
    except Exception:
        app.logger.exception("Error al reubicar estacionamiento")
        return jsonify({"error": "No se pudo reubicar el estacionamiento"}), 500


# Consultar la capacidad configurada de las filas (administrador).
@app.route("/api/configuracion/filas", methods=["GET"])
@rol_requerido("administrador")
def get_configuracion_filas():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("SELECT subsuelo, fila, capacidad FROM configuracion_filas ORDER BY subsuelo, fila;")
                filas = cursor.fetchall()
        return jsonify([{"subsuelo": f[0], "fila": f[1], "capacidad": f[2]} for f in filas]), 200
    except Exception:
        app.logger.exception("Error al consultar configuración de filas")
        return jsonify({"error": "No se pudo consultar la configuración de filas"}), 500


# Agregar un puesto al final de una fila existente o crear la siguiente fila.
@app.route("/api/puestos", methods=["POST"])
@rol_requerido("administrador")
def agregar_puesto():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400
    subsuelo, fila, capacidad = data.get("subsuelo"), data.get("fila"), data.get("capacidad")
    if any(not isinstance(v, int) or isinstance(v, bool) or v < 1 for v in (subsuelo, fila, capacidad)):
        return jsonify({"error": "Subsuelo, fila y capacidad deben ser enteros positivos"}), 400
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("LOCK TABLE puestos IN SHARE ROW EXCLUSIVE MODE;")
                cursor.execute("LOCK TABLE configuracion_filas IN SHARE ROW EXCLUSIVE MODE;")
                cursor.execute("SELECT COALESCE(MAX(fila), 0) FROM configuracion_filas WHERE subsuelo=%s;", (subsuelo,))
                ultima_fila = cursor.fetchone()[0]
                cursor.execute("SELECT capacidad FROM configuracion_filas WHERE subsuelo=%s AND fila=%s FOR UPDATE;", (subsuelo, fila))
                config = cursor.fetchone()
                if config is None:
                    if fila != ultima_fila + 1:
                        return jsonify({"error": "Solo se puede crear la siguiente fila del subsuelo"}), 400
                    cursor.execute("INSERT INTO configuracion_filas(subsuelo,fila,capacidad) VALUES(%s,%s,%s);", (subsuelo, fila, capacidad))
                cursor.execute("SELECT COUNT(*) FROM puestos WHERE subsuelo=%s AND fila=%s;", (subsuelo, fila))
                cursor.execute("SELECT COUNT(*) FROM puestos WHERE activo=TRUE AND subsuelo=%s AND fila=%s;", (subsuelo, fila))
                puestos_en_fila = cursor.fetchone()[0]
                if capacidad < puestos_en_fila:
                    return jsonify({"error": "La capacidad no puede ser menor que los puestos que ya existen en la fila"}), 409
                if puestos_en_fila >= capacidad:
                    return jsonify({"error": "La fila ya alcanzó su capacidad"}), 409
                if config is not None and capacidad != config[0]:
                    cursor.execute("UPDATE configuracion_filas SET capacidad=%s WHERE subsuelo=%s AND fila=%s;", (capacidad, subsuelo, fila))
                cursor.execute("SELECT COALESCE(MAX(posicion_fila),0)+1 FROM puestos WHERE subsuelo=%s AND fila=%s;", (subsuelo, fila))
                cursor.execute("SELECT COALESCE(MAX(posicion_fila),0)+1 FROM puestos WHERE activo=TRUE AND subsuelo=%s AND fila=%s;", (subsuelo, fila))
                posicion = cursor.fetchone()[0]
                cursor.execute("INSERT INTO puestos(codigo,estado,subsuelo,fila,posicion_fila) VALUES(%s,'disponible',%s,%s,%s) RETURNING id_puesto;", ("TMP-" + os.urandom(6).hex(), subsuelo, fila, posicion))
                id_nuevo = cursor.fetchone()[0]
                cursor.execute("SELECT id_puesto FROM puestos ORDER BY subsuelo,fila,posicion_fila,id_puesto;")
                cursor.execute("SELECT id_puesto FROM puestos WHERE activo=TRUE ORDER BY subsuelo,fila,posicion_fila,id_puesto;")
                ids = [r[0] for r in cursor.fetchall()]
                # Evitar colisión de UNIQUE durante renumeración con códigos temporales.
                for idx, pid in enumerate(ids, 1):
                    cursor.execute("UPDATE puestos SET codigo=%s WHERE id_puesto=%s;", (f"TMP-{idx}", pid))
                for pid in ids:
                    cursor.execute("SELECT subsuelo,fila,posicion_fila FROM puestos WHERE id_puesto=%s;", (pid,))
                    piso, fila_numero, posicion_numero = cursor.fetchone()
                    cursor.execute("UPDATE puestos SET codigo=%s WHERE id_puesto=%s;", (codigo_visible_puesto(piso, fila_numero, posicion_numero), pid))
                codigo = codigo_visible_puesto(subsuelo, fila, posicion)
        return jsonify({"message": "Puesto agregado", "id_puesto": id_nuevo, "codigo": codigo, "subsuelo": subsuelo, "fila": fila, "posicion_fila": posicion}), 201
    except Exception:
        app.logger.exception("Error al agregar puesto")
        return jsonify({"error": "No se pudo agregar el puesto"}), 500


@app.route("/api/puestos/<int:id_puesto>/estado", methods=["PATCH"])
@rol_requerido("administrador")
def cambiar_estado_puesto(id_puesto):
    data = request.get_json(silent=True)
    estado_nuevo = data.get("estado") if isinstance(data, dict) else None
    if estado_nuevo not in ("disponible", "inhabilitado"):
        return jsonify({"error": "El estado debe ser disponible o inhabilitado"}), 400
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("SELECT estado FROM puestos WHERE id_puesto=%s AND activo=TRUE FOR UPDATE;", (id_puesto,))
                puesto = cursor.fetchone()
                if puesto is None:
                    return jsonify({"error": "El puesto no existe"}), 404
                estado_actual = puesto[0]
                if estado_nuevo == "inhabilitado" and estado_actual != "disponible":
                    return jsonify({"error": "Solo se puede inhabilitar un puesto disponible; libera su uso primero"}), 409
                if estado_nuevo == "disponible" and estado_actual != "inhabilitado":
                    return jsonify({"error": "Solo se puede habilitar un puesto que esté inhabilitado"}), 409
                if estado_nuevo == "inhabilitado":
                    cursor.execute("""
                        SELECT EXISTS (
                            SELECT 1 FROM registros_estacionamiento
                            WHERE id_puesto=%s AND fecha_salida IS NULL
                        );
                    """, (id_puesto,))
                    if cursor.fetchone()[0]:
                        return jsonify({"error": "El puesto tiene una entrada activa y no se puede inhabilitar"}), 409
                cursor.execute("UPDATE puestos SET estado=%s WHERE id_puesto=%s;", (estado_nuevo, id_puesto))
        return jsonify({"message": "Estado del puesto actualizado", "id_puesto": id_puesto, "estado": estado_nuevo}), 200
    except Exception:
        app.logger.exception("Error al cambiar estado del puesto")
        return jsonify({"error": "No se pudo cambiar el estado del puesto"}), 500


@app.route("/api/puestos/<int:id_puesto>", methods=["DELETE"])
@rol_requerido("administrador")
def eliminar_puesto(id_puesto):
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("LOCK TABLE puestos IN SHARE ROW EXCLUSIVE MODE;")
                cursor.execute("""
                    SELECT codigo, estado, subsuelo, fila, posicion_fila
                    FROM puestos
                    WHERE id_puesto=%s AND activo=TRUE
                    FOR UPDATE;
                """, (id_puesto,))
                puesto = cursor.fetchone()
                if puesto is None:
                    return jsonify({"error": "El puesto no existe o ya fue eliminado"}), 404
                codigo_anterior, estado, subsuelo, fila, posicion = puesto
                codigo_anterior = codigo_visible_puesto(subsuelo, fila, posicion)
                if estado not in ("disponible", "inhabilitado"):
                    return jsonify({"error": "No se puede eliminar un puesto ocupado"}), 409

                cursor.execute("""
                    SELECT EXISTS (
                        SELECT 1 FROM registros_estacionamiento
                        WHERE id_puesto=%s AND fecha_salida IS NULL
                    );
                """, (id_puesto,))
                if cursor.fetchone()[0]:
                    return jsonify({"error": "El puesto tiene una entrada activa y no se puede eliminar"}), 409

                # Archivar la fila para conservar las llaves foráneas del historial.
                cursor.execute("UPDATE puestos SET activo=FALSE, estado='inhabilitado', codigo=%s WHERE id_puesto=%s;", (f"ARCH-{id_puesto}", id_puesto))

                # Compactar la fila en orden descendente para no chocar con la restricción única.
                cursor.execute("""
                    SELECT id_puesto FROM puestos
                    WHERE activo=TRUE AND subsuelo=%s AND fila=%s
                      AND posicion_fila>%s
                    ORDER BY posicion_fila DESC;
                """, (subsuelo, fila, posicion))
                posteriores = cursor.fetchall()
                for (id_posterior,) in posteriores:
                    cursor.execute("UPDATE puestos SET posicion_fila=posicion_fila-1 WHERE id_puesto=%s;", (id_posterior,))

                # Renumerar los códigos visibles en orden de subsuelo, fila y posición.
                cursor.execute("SELECT id_puesto FROM puestos WHERE activo=TRUE ORDER BY subsuelo,fila,posicion_fila,id_puesto;")
                ids_activos = [row[0] for row in cursor.fetchall()]
                for indice, id_activo in enumerate(ids_activos, 1):
                    cursor.execute("UPDATE puestos SET codigo=%s WHERE id_puesto=%s;", (f"TMP-{indice}", id_activo))
                for id_activo in ids_activos:
                    cursor.execute("SELECT subsuelo,fila,posicion_fila FROM puestos WHERE id_puesto=%s;", (id_activo,))
                    piso, fila_numero, posicion_numero = cursor.fetchone()
                    cursor.execute("UPDATE puestos SET codigo=%s WHERE id_puesto=%s;", (codigo_visible_puesto(piso, fila_numero, posicion_numero), id_activo))

        return jsonify({
            "message": "Puesto eliminado del mapa; el historial se conservó",
            "id_puesto": id_puesto,
            "codigo_anterior": codigo_anterior,
        }), 200
    except Exception:
        app.logger.exception("Error al eliminar puesto")
        return jsonify({"error": "No se pudo eliminar el puesto"}), 500


# Coordenadas del parqueadero; la app exige ubicacion solo al empleado que registra su propia entrada.
LATITUD_PARQUEADERO = -0.20105805811921515
LONGITUD_PARQUEADERO = -78.49827731097928
RADIO_ENTRADA_METROS = 100.0
PRECISION_MAXIMA_METROS = 50.0


def calcular_distancia_metros(latitud_1, longitud_1, latitud_2, longitud_2):
    radio_tierra = 6371000.0
    latitud_1, longitud_1, latitud_2, longitud_2 = map(
        math.radians, (latitud_1, longitud_1, latitud_2, longitud_2)
    )
    diferencia_latitud = latitud_2 - latitud_1
    diferencia_longitud = longitud_2 - longitud_1
    a = (
        math.sin(diferencia_latitud / 2) ** 2
        + math.cos(latitud_1) * math.cos(latitud_2)
        * math.sin(diferencia_longitud / 2) ** 2
    )
    a = min(1.0, max(0.0, a))
    return radio_tierra * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


# Registrar entrada al estacionamiento
# Registra la entrada tras validar permisos, ubicación GPS y disponibilidad del puesto.
@app.route("/api/estacionamiento/entrada", methods=["POST"])
@jwt_required()
def registrar_entrada():
    data = request.get_json(silent=True)

    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400

    id_usuario = data.get("id_usuario")
    id_puesto = data.get("id_puesto")
    nombre_visitante = data.get("nombre_visitante")
    id_actor = get_jwt_identity()
    es_administrador = get_jwt().get("rol") == "administrador"
    es_visitante = nombre_visitante is not None

    if es_visitante and not es_administrador:
        return jsonify({"error": "Solo el administrador puede autorizar visitantes"}), 403
    if es_administrador and (not isinstance(id_puesto, int) or isinstance(id_puesto, bool) or id_puesto <= 0):
        return jsonify({"error": "El administrador debe seleccionar un puesto disponible"}), 400
    if es_visitante:
        if not isinstance(nombre_visitante, str) or not nombre_visitante.strip() or len(nombre_visitante.strip()) > 150 or id_usuario is not None:
            return jsonify({"error": "Indica solo el nombre del visitante (máximo 150 caracteres)"}), 400
        id_usuario = None
    elif es_administrador:
        if not isinstance(id_usuario, int) or isinstance(id_usuario, bool) or id_usuario <= 0:
            return jsonify({"error": "Selecciona un empleado válido"}), 400
    else:
        if id_puesto is not None:
            return jsonify({"error": "El puesto se asigna automáticamente al empleado"}), 400
        try:
            id_usuario = int(id_actor)
        except (TypeError, ValueError):
            return jsonify({"error": "La identidad del token no es válida"}), 401

    token_seguimiento = secrets.token_urlsafe(32) if not es_administrador else None
    ubicacion_entrada = None
    if not es_administrador:
        latitud = data.get("latitud")
        longitud = data.get("longitud")
        precision = data.get("precision_metros")
        valores_ubicacion = (latitud, longitud, precision)
        if any(
            not isinstance(valor, (int, float)) or isinstance(valor, bool)
            for valor in valores_ubicacion
        ):
            return jsonify({"error": "Obtén una ubicación GPS válida e intenta nuevamente"}), 400
        try:
            latitud, longitud, precision = map(float, valores_ubicacion)
        except (OverflowError, TypeError, ValueError):
            return jsonify({"error": "Obtén una ubicación GPS válida e intenta nuevamente"}), 400
        if not all(math.isfinite(valor) for valor in (latitud, longitud, precision)):
            return jsonify({"error": "Obtén una ubicación GPS válida e intenta nuevamente"}), 400
        if not (-90 <= latitud <= 90 and -180 <= longitud <= 180):
            return jsonify({"error": "Las coordenadas GPS no son válidas"}), 400
        if precision < 0 or precision > PRECISION_MAXIMA_METROS:
            return jsonify({"error": "El GPS debe tener una precisión de 50 metros o mejor; espera y vuelve a intentarlo"}), 422
        distancia = calcular_distancia_metros(
            latitud, longitud, LATITUD_PARQUEADERO, LONGITUD_PARQUEADERO
        )
        if distancia > RADIO_ENTRADA_METROS:
            return jsonify({"error": "Debes estar dentro de los 100 metros del parqueadero para registrar tu entrada"}), 403
        ubicacion_entrada = (latitud, longitud, precision)

    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                if id_usuario is not None:
                    cursor.execute("SELECT id_usuario FROM usuarios WHERE id_usuario=%s AND activo=TRUE AND rol='empleado' FOR UPDATE;", (id_usuario,))
                    if cursor.fetchone() is None:
                        return jsonify({"error": "El empleado no existe o está inactivo"}), 404
                    cursor.execute("SELECT 1 FROM registros_estacionamiento WHERE id_usuario=%s AND fecha_salida IS NULL LIMIT 1;", (id_usuario,))
                    if cursor.fetchone():
                        return jsonify({"error": "El usuario ya tiene un estacionamiento activo"}), 409

                if es_administrador:
                    cursor.execute("SELECT id_puesto,codigo,estado,subsuelo,fila,posicion_fila FROM puestos WHERE id_puesto=%s FOR UPDATE;", (id_puesto,))
                    cursor.execute("SELECT id_puesto,codigo,estado,subsuelo,fila,posicion_fila FROM puestos WHERE id_puesto=%s AND activo=TRUE FOR UPDATE;", (id_puesto,))
                    puesto = cursor.fetchone()
                    if puesto is None:
                        return jsonify({"error": "El puesto no existe"}), 404
                    if puesto[2] != "disponible":
                        return jsonify({"error": "El puesto no está disponible"}), 409
                else:
                    cursor.execute("SELECT id_puesto,codigo,estado,subsuelo,fila,posicion_fila FROM puestos WHERE estado='disponible' ORDER BY subsuelo,fila,posicion_fila LIMIT 1 FOR UPDATE SKIP LOCKED;")
                    cursor.execute("SELECT id_puesto,codigo,estado,subsuelo,fila,posicion_fila FROM puestos WHERE activo=TRUE AND estado='disponible' ORDER BY subsuelo,fila,posicion_fila LIMIT 1 FOR UPDATE SKIP LOCKED;")
                    puesto = cursor.fetchone()
                    if puesto is None:
                        return jsonify({"error": "No hay puestos disponibles"}), 409
                    id_puesto = puesto[0]

                cursor.execute("""
                INSERT INTO registros_estacionamiento
                        (id_usuario,id_puesto,nombre_visitante,entrada_registrada_por,
                         codigo_puesto_snapshot,subsuelo_snapshot,fila_snapshot,posicion_fila_snapshot,
                         latitud_entrada,longitud_entrada,precision_ubicacion_metros,token_seguimiento_hash)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                    RETURNING id_registro,fecha_entrada;
                """, (id_usuario, id_puesto, nombre_visitante.strip() if es_visitante else None,
                      id_actor if es_administrador else None, codigo_visible_puesto(puesto[3], puesto[4], puesto[5]), puesto[3], puesto[4], puesto[5],
                      *(ubicacion_entrada or (None, None, None)),
                      hash_token_seguimiento(token_seguimiento) if token_seguimiento else None))
                registro = cursor.fetchone()
                cursor.execute("UPDATE puestos SET estado='ocupado' WHERE id_puesto=%s;", (id_puesto,))
        return jsonify({"message": "Entrada registrada correctamente", "id_registro": registro[0],
            "id_usuario": id_usuario, "id_puesto": id_puesto, "codigo_puesto": codigo_visible_puesto(puesto[3], puesto[4], puesto[5]),
            "subsuelo": puesto[3], "fila": puesto[4], "posicion_fila": puesto[5],
            "fecha_entrada": registro[1].isoformat(), "token_seguimiento": token_seguimiento,
            "latitud_entrada": ubicacion_entrada[0] if ubicacion_entrada else None,
            "longitud_entrada": ubicacion_entrada[1] if ubicacion_entrada else None,
            "precision_entrada_metros": ubicacion_entrada[2] if ubicacion_entrada else None}), 201
    except Exception:
        app.logger.exception("Error al registrar la entrada")
        return jsonify({"error": "No se pudo registrar la entrada"}), 500


# Consultar la entrada activa del empleado autenticado para reanudar el aviso GPS.
@app.route("/api/estacionamiento/mi-entrada", methods=["GET"])
@jwt_required()
def get_mi_entrada_activa():
    if get_jwt().get("rol") != "empleado":
        return jsonify({"error": "Esta consulta es solo para empleados"}), 403
    try:
        id_usuario = int(get_jwt_identity())
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT r.id_registro, r.id_usuario, r.id_puesto, p.codigo, r.fecha_entrada,
                           r.latitud_entrada, r.longitud_entrada, r.precision_ubicacion_metros
                    FROM registros_estacionamiento r
                    JOIN puestos p ON p.id_puesto = r.id_puesto
                    WHERE r.id_usuario = %s AND r.fecha_salida IS NULL
                    ORDER BY r.fecha_entrada DESC
                    LIMIT 1;
                """, (id_usuario,))
                fila = cursor.fetchone()
                if fila is not None:
                    token_seguimiento = secrets.token_urlsafe(32)
                    cursor.execute("UPDATE registros_estacionamiento SET token_seguimiento_hash=%s WHERE id_registro=%s AND fecha_salida IS NULL", (hash_token_seguimiento(token_seguimiento), fila[0]))
        if fila is None:
            return jsonify(None), 200
        return jsonify({
            "id_registro": fila[0],
            "id_usuario": fila[1],
            "id_puesto": fila[2],
            "codigo_puesto": fila[3],
            "fecha_entrada": fila[4].isoformat(),
            "latitud_entrada": fila[5],
            "longitud_entrada": fila[6],
            "precision_entrada_metros": fila[7],
            "token_seguimiento": token_seguimiento,
        }), 200
    except (TypeError, ValueError):
        return jsonify({"error": "La identidad del empleado no es válida"}), 401
    except Exception:
        app.logger.exception("Error al consultar la entrada activa del empleado")
        return jsonify({"error": "No se pudo consultar tu entrada activa"}), 500


# Registrar una detección GPS desde el servicio del empleado (token limitado a una entrada).
# Guarda la primera detección GPS fuera del radio usando el token temporal del seguimiento.
@app.route("/api/estacionamiento/alerta-salida", methods=["POST"])
def crear_alerta_salida():
    data = request.get_json(silent=True)
    token = request.headers.get("X-Monitor-Token", "")
    if not isinstance(data, dict) or not token:
        return jsonify({"error": "La alerta no contiene credenciales válidas"}), 401
    id_registro = data.get("id_registro")
    id_usuario = data.get("id_usuario")
    if not isinstance(id_registro, int) or isinstance(id_registro, bool) or not isinstance(id_usuario, int) or isinstance(id_usuario, bool):
        return jsonify({"error": "La entrada activa no es válida"}), 400
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("SELECT id_usuario, token_seguimiento_hash FROM registros_estacionamiento WHERE id_registro=%s AND fecha_salida IS NULL FOR UPDATE", (id_registro,))
                registro = cursor.fetchone()
                if not registro or registro[0] != id_usuario or not registro[1] or not hmac.compare_digest(registro[1], hash_token_seguimiento(token)):
                    return jsonify({"error": "El seguimiento ya no está autorizado"}), 403
                cursor.execute("""
                    INSERT INTO alertas_salida (id_registro,id_usuario)
                    VALUES (%s,%s)
                    ON CONFLICT (id_registro) WHERE respuesta_en IS NULL
                    DO UPDATE SET detectada_en=LEAST(alertas_salida.detectada_en, EXCLUDED.detectada_en)
                    RETURNING id_alerta, detectada_en;
                """, (id_registro,id_usuario))
                alerta = cursor.fetchone()
        return jsonify({"id_alerta": alerta[0], "detectada_en": alerta[1].isoformat()}), 201
    except Exception:
        app.logger.exception("Error al registrar la alerta de salida")
        return jsonify({"error": "No se pudo guardar la alerta de salida"}), 500


@app.route("/api/estacionamiento/alerta-salida/respuesta", methods=["POST"])
def responder_alerta_salida():
    data = request.get_json(silent=True)
    token = request.headers.get("X-Monitor-Token", "")
    respuesta = data.get("respuesta") if isinstance(data, dict) else None
    if not token or respuesta not in ("permanece", "regreso"):
        return jsonify({"error": "La respuesta no es válida"}), 400
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT id_registro,id_usuario FROM registros_estacionamiento
                    WHERE fecha_salida IS NULL AND token_seguimiento_hash=%s
                    FOR UPDATE;
                """, (hash_token_seguimiento(token),))
                registro=cursor.fetchone()
                if registro is None:
                    return jsonify({"error":"El seguimiento ya no está autorizado"}),403
                cursor.execute("""
                    UPDATE alertas_salida SET respuesta=%s,respuesta_en=CURRENT_TIMESTAMP
                    WHERE id_registro=%s AND respuesta_en IS NULL
                    RETURNING id_alerta;
                """, (respuesta,registro[0]))
                alerta=cursor.fetchone()
                if alerta is None and respuesta == "permanece":
                    cursor.execute("""
                        INSERT INTO alertas_salida (id_registro,id_usuario,respuesta,respuesta_en)
                        VALUES (%s,%s,'permanece',CURRENT_TIMESTAMP)
                        ON CONFLICT (id_registro) WHERE respuesta_en IS NULL
                        DO UPDATE SET respuesta='permanece',respuesta_en=CURRENT_TIMESTAMP
                        RETURNING id_alerta;
                    """, (registro[0],registro[1]))
                    alerta=cursor.fetchone()
        return jsonify({"actualizada":True,"id_alerta":alerta[0] if alerta else None}),200
    except Exception:
        app.logger.exception("Error al guardar respuesta de alerta")
        return jsonify({"error": "No se pudo guardar tu respuesta"}), 500

@app.route("/api/notificaciones/dispositivo", methods=["POST"])
@jwt_required()
def registrar_dispositivo_notificacion():
    if get_jwt().get("rol") not in ("administrador", "empleado"):
        return jsonify({"error": "Este usuario no puede registrar notificaciones"}), 403
    data=request.get_json(silent=True)
    token=data.get("expo_push_token") if isinstance(data,dict) else None
    if not isinstance(token,str) or not token.startswith(("ExponentPushToken[","ExpoPushToken[")):
        return jsonify({"error":"El token de notificación no es válido"}),400
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    INSERT INTO dispositivos_notificacion (id_usuario,expo_push_token,activo,actualizado_en)
                    VALUES (%s,%s,TRUE,CURRENT_TIMESTAMP)
                    ON CONFLICT (expo_push_token) DO UPDATE
                    SET id_usuario=EXCLUDED.id_usuario,activo=TRUE,actualizado_en=CURRENT_TIMESTAMP;
                """, (int(get_jwt_identity()),token))
        return jsonify({"registrado":True}),201
    except Exception:
        app.logger.exception("Error al guardar dispositivo de notificación")
        return jsonify({"error":"No se pudo registrar este dispositivo"}),500


@app.route("/api/alertas-salida", methods=["GET"])
@rol_requerido("administrador")
def listar_alertas_salida_admin():
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("""
                    SELECT a.id_alerta,a.id_registro,a.id_usuario,u.nombre,p.codigo,
                           a.detectada_en
                    FROM alertas_salida a
                    JOIN usuarios u ON u.id_usuario=a.id_usuario
                    JOIN registros_estacionamiento r ON r.id_registro=a.id_registro
                    LEFT JOIN puestos p ON p.id_puesto=r.id_puesto
                    WHERE a.respuesta_en IS NULL AND a.detectada_en <= CURRENT_TIMESTAMP - (%s * INTERVAL '1 minute')
                      AND a.admin_verificada_en IS NULL AND r.fecha_salida IS NULL
                    ORDER BY a.detectada_en DESC LIMIT 100;
                """, (ALERTA_SALIDA_MINUTOS_ESCALACION,))
                filas=cursor.fetchall()
        return jsonify([{"id_alerta":r[0],"id_registro":r[1],"id_usuario":r[2],"nombre":r[3],"puesto":r[4],"detectada_en":r[5].isoformat()} for r in filas]),200
    except Exception:
        app.logger.exception("Error al listar alertas administrativas")
        return jsonify({"error":"No se pudieron consultar las alertas"}),500


@app.route("/api/alertas-salida/<int:id_alerta>/verificada", methods=["POST"])
@rol_requerido("administrador")
def marcar_alerta_salida_verificada(id_alerta):
    try:
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute("UPDATE alertas_salida SET admin_verificada_en=CURRENT_TIMESTAMP,admin_verificada_por=%s WHERE id_alerta=%s AND admin_verificada_en IS NULL RETURNING id_alerta", (int(get_jwt_identity()),id_alerta))
                actualizada=cursor.fetchone() is not None
        return jsonify({"actualizada":actualizada}),200
    except Exception:
        app.logger.exception("Error al cerrar alerta administrativa")
        return jsonify({"error":"No se pudo cerrar la alerta"}),500


# Registrar salida del estacionamiento
# Registra la salida, calcula la duración y libera el puesto del registro activo.
@app.route("/api/estacionamiento/salida", methods=["POST"])
@jwt_required()
def registrar_salida():
    data = request.get_json(silent=True)

    if not isinstance(data, dict):
        return jsonify({"error": "Se requiere un JSON válido"}), 400

    id_usuario = data.get("id_usuario")
    id_registro = data.get("id_registro")

    # Verificar los permisos del usuario autenticado
    id_autenticado = get_jwt_identity()
    rol_usuario = get_jwt().get("rol")

    # Solo el administrador puede referirse a un registro específico; los
    # empleados siempre liberan su propio registro activo mediante id_usuario.
    if rol_usuario != "administrador" and id_registro is not None:
        return jsonify({"error": "No tienes permiso para seleccionar ese registro"}), 403
    if rol_usuario != "administrador":
        id_registro = None

    if rol_usuario != "administrador" and str(id_usuario) != str(id_autenticado):
        return jsonify({"error": "No puedes registrar la salida de otro usuario"}), 403

    # Validar el identificador del usuario
    usar_id_registro = (
        rol_usuario == "administrador"
        and isinstance(id_registro, int)
        and not isinstance(id_registro, bool)
        and id_registro > 0
    )
    id_usuario_valido = (
        isinstance(id_usuario, int)
        and not isinstance(id_usuario, bool)
        and id_usuario > 0
    )
    id_validado = usar_id_registro or id_usuario_valido
    if not id_validado:
        return (
            jsonify(
                {"error": "El identificador del usuario debe ser un entero positivo"}
            ),
            400,
        )

    try:
        id_registrador = int(id_autenticado)
        tokens_empleado = []
        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                if usar_id_registro:
                    cursor.execute("""
                        SELECT id_registro, id_puesto, fecha_entrada, id_usuario, nombre_visitante
                        FROM registros_estacionamiento
                        WHERE fecha_salida IS NULL AND id_registro = %s
                        LIMIT 1 FOR UPDATE;
                    """, (id_registro,))
                else:
                    id_usuario_consulta = id_usuario
                    cursor.execute("""
                        SELECT id_registro, id_puesto, fecha_entrada, id_usuario, nombre_visitante
                        FROM registros_estacionamiento
                        WHERE fecha_salida IS NULL AND id_usuario = %s
                        ORDER BY fecha_entrada DESC
                        LIMIT 1 FOR UPDATE;
                    """, (id_usuario_consulta,))

                registro = cursor.fetchone()
                if registro is None:
                    return jsonify({"error": "El usuario no tiene una entrada activa"}), 404

                # Si existe una alerta GPS pendiente, la hora de salida se fija
                # a la primera detección registrada; la respuesta_en de la alerta
                # conserva por separado la hora real en que se confirmó la salida.
                cursor.execute("""
                    SELECT id_alerta, detectada_en
                    FROM alertas_salida
                    WHERE id_registro=%s AND respuesta_en IS NULL
                    ORDER BY detectada_en ASC
                    LIMIT 1 FOR UPDATE;
                """, (registro[0],))
                alerta_pendiente = cursor.fetchone()
                fecha_salida_registrada = alerta_pendiente[1] if alerta_pendiente else None

                id_puesto = registro[1]
                cursor.execute("SELECT codigo FROM puestos WHERE id_puesto=%s;", (id_puesto,))
                fila_puesto = cursor.fetchone()
                puesto_codigo = fila_puesto[0] if fila_puesto else None

                cursor.execute("""
                    UPDATE registros_estacionamiento
                    SET fecha_salida = COALESCE(%s, CURRENT_TIMESTAMP), salida_registrada_por = %s
                    WHERE id_registro = %s
                    RETURNING fecha_salida, fecha_salida - fecha_entrada;
                """, (fecha_salida_registrada, id_registrador, registro[0]))
                resultado_salida = cursor.fetchone()
                fecha_salida = resultado_salida[0]
                duracion = resultado_salida[1]

                cursor.execute("UPDATE puestos SET estado = 'disponible' WHERE id_puesto = %s;", (id_puesto,))
                cursor.execute("UPDATE registros_estacionamiento SET token_seguimiento_hash=NULL WHERE id_registro=%s", (registro[0],))
                cursor.execute("UPDATE alertas_salida SET respuesta='salida', respuesta_en=CURRENT_TIMESTAMP WHERE id_registro=%s AND respuesta_en IS NULL", (registro[0],))
                if rol_usuario == "administrador" and registro[3] is not None:
                    cursor.execute("SELECT expo_push_token FROM dispositivos_notificacion WHERE id_usuario=%s AND activo=TRUE", (registro[3],))
                    tokens_empleado = [fila[0] for fila in cursor.fetchall()]
    except (TypeError, ValueError):
        return jsonify({"error": "La identidad de la sesión no es válida. Inicia sesión nuevamente."}), 401
    except Exception:
        app.logger.exception("Error interno al registrar la salida")
        return jsonify({"error": "Flask recibió la solicitud, pero no pudo completar la salida. Revisa la terminal del servidor."}), 500

    # Avisar al empleado por push incluso si su app está minimizada o su sesión venció.
    if tokens_empleado:
        enviar_push_expo(
            tokens_empleado,
            "Puesto liberado por administración",
            f"Tu salida fue registrada y el puesto {puesto_codigo or ''} quedó disponible.",
            {"tipo": "puesto_liberado", "id_registro": registro[0], "_channel_id": "alertas-salida"},
        )

    # Confirmar la salida
    return (
        jsonify(
            {
                "message": "Salida registrada correctamente",
                "id_registro": registro[0],
                "id_usuario": registro[3],
                "nombre_visitante": registro[4],
                "codigo_puesto": puesto_codigo if 'puesto_codigo' in locals() else None,
                "id_puesto": id_puesto,
                "fecha_entrada": registro[2].isoformat(),
                "fecha_salida": fecha_salida.isoformat(),
                "salida_ajustada_a_primera_alerta": alerta_pendiente is not None,
                "fecha_confirmacion_salida": datetime.now(timezone.utc).isoformat(),
                "duracion": str(duracion),
            }
        ),
        200,
    )


# Consultar el reporte de estacionamiento
@app.route("/api/reportes/estacionamiento", methods=["GET"])
@rol_requerido("administrador")
def reporte_estacionamiento():
    try:

        id_usuario_texto = request.args.get("id_usuario")
        fecha_desde_texto = request.args.get("fecha_desde")
        fecha_hasta_texto = request.args.get("fecha_hasta")

        # Validar el ID del usuario
        if id_usuario_texto is not None:
            try:
                id_usuario = int(id_usuario_texto)
                if id_usuario <= 0:
                    raise ValueError
            except ValueError:
                return jsonify({
                    "error": "id_usuario debe ser un entero positivo"
                }), 400
        else:
            id_usuario = None

        # Validar las fechas
        try:
            fecha_desde = (
                date.fromisoformat(fecha_desde_texto)
                if fecha_desde_texto else None
            )
            fecha_hasta = (
                date.fromisoformat(fecha_hasta_texto)
                if fecha_hasta_texto else None
            )
        except ValueError:
            return jsonify({
                "error": "Las fechas deben tener el formato AAAA-MM-DD y ser válidas"
            }), 400

        # Validar el orden de las fechas
        if fecha_desde and fecha_hasta and fecha_desde > fecha_hasta:
            return jsonify({
                "error": "fecha_desde no puede ser posterior a fecha_hasta"
            }), 400


        consulta = """
            SELECT
                r.id_registro,
                r.id_usuario,
                COALESCE(u.nombre, r.nombre_visitante, 'Sin nombre'),
                CASE WHEN r.nombre_visitante IS NOT NULL THEN 'Visitante' ELSE 'Empleado' END,
                COALESCE(r.codigo_puesto_snapshot, p.codigo),
                COALESCE(r.subsuelo_snapshot, p.subsuelo),
                r.fecha_entrada,
                r.fecha_salida,
                COALESCE(r.fecha_salida, CURRENT_TIMESTAMP) - r.fecha_entrada AS duracion,
                GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (
                    COALESCE(r.fecha_salida, CURRENT_TIMESTAMP) - r.fecha_entrada
                )) / 86400))::INTEGER AS dias_uso
            FROM registros_estacionamiento r
            LEFT JOIN usuarios u
                ON u.id_usuario = r.id_usuario
            INNER JOIN puestos p
                ON p.id_puesto = r.id_puesto
            WHERE 1=1
              AND (r.id_usuario IS NULL OR r.fecha_entrada >= u.fecha_creacion)
        """

        parametros = []

        if id_usuario is not None:
            consulta += " AND r.id_usuario = %s"
            parametros.append(id_usuario)

        if fecha_desde:
            consulta += " AND r.fecha_entrada::date >= %s"
            parametros.append(fecha_desde)

        if fecha_hasta:
            consulta += " AND r.fecha_entrada::date <= %s"
            parametros.append(fecha_hasta)

        consulta += " ORDER BY r.fecha_entrada DESC"

        with obtener_conexion() as conexion:
            with conexion.cursor() as cursor:
                cursor.execute(consulta, parametros)
                filas = cursor.fetchall()

        reportes = []
        for fila in filas:
            duracion_segundos = max(0, int(round(fila[8].total_seconds())))
            horas, resto = divmod(duracion_segundos, 3600)
            minutos, segundos = divmod(resto, 60)
            reportes.append({
                "id_registro": fila[0],
                "id_usuario": fila[1],
                "nombre": fila[2],
                "tipo": fila[3],
                "puesto": fila[4],
                "subsuelo": fila[5],
                "fecha_entrada": fila[6].isoformat(),
                "fecha_salida": fila[7].isoformat() if fila[7] else None,
                "duracion": f"{horas}:{minutos:02d}:{segundos:02d}",
                "duracion_segundos": duracion_segundos,
                "dias_uso": fila[9],
            })

        return jsonify(reportes), 200

    except Exception:
        app.logger.exception(
            "Error al generar el reporte de estacionamiento"
        )
        return (
            jsonify({
                "error": "No se pudo generar el reporte de estacionamiento"
            }),
            500,
        )



def _crear_archivo_xlsx(hojas):
    """Construye un libro XLSX sencillo con la biblioteca estándar de Python."""
    ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rel_ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    pkg_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    ET.register_namespace("", ns)
    ET.register_namespace("r", rel_ns)

    def etiqueta(nombre):
        return f"{{{ns}}}{nombre}"

    def columna_excel(numero):
        salida = ""
        while numero:
            numero, resto = divmod(numero - 1, 26)
            salida = chr(65 + resto) + salida
        return salida

    contenido = io.BytesIO()
    with zipfile.ZipFile(contenido, "w", zipfile.ZIP_DEFLATED) as archivo:
        tipos = ET.Element("{http://schemas.openxmlformats.org/package/2006/content-types}Types")
        ET.SubElement(tipos, "{http://schemas.openxmlformats.org/package/2006/content-types}Default", Extension="rels", ContentType="application/vnd.openxmlformats-package.relationships+xml")
        ET.SubElement(tipos, "{http://schemas.openxmlformats.org/package/2006/content-types}Default", Extension="xml", ContentType="application/xml")
        ET.SubElement(tipos, "{http://schemas.openxmlformats.org/package/2006/content-types}Override", PartName="/xl/workbook.xml", ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml")
        for i in range(1, len(hojas) + 1):
            ET.SubElement(tipos, "{http://schemas.openxmlformats.org/package/2006/content-types}Override", PartName=f"/xl/worksheets/sheet{i}.xml", ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml")
        archivo.writestr("[Content_Types].xml", ET.tostring(tipos, encoding="utf-8", xml_declaration=True))

        raiz_rel = ET.Element(f"{{{pkg_ns}}}Relationships")
        ET.SubElement(raiz_rel, f"{{{pkg_ns}}}Relationship", Id="rId1", Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument", Target="xl/workbook.xml")
        archivo.writestr("_rels/.rels", ET.tostring(raiz_rel, encoding="utf-8", xml_declaration=True))

        libro = ET.Element(etiqueta("workbook"))
        lista = ET.SubElement(libro, etiqueta("sheets"))
        for i, (nombre, filas) in enumerate(hojas, 1):
            ET.SubElement(lista, etiqueta("sheet"), name=nombre[:31], sheetId=str(i), **{f"{{{rel_ns}}}id": f"rId{i}"})
            hoja = ET.Element(etiqueta("worksheet"))
            datos = ET.SubElement(hoja, etiqueta("sheetData"))
            for num_fila, valores in enumerate(filas, 1):
                fila = ET.SubElement(datos, etiqueta("row"), r=str(num_fila))
                for num_col, valor in enumerate(valores, 1):
                    if valor is None:
                        valor = ""
                    referencia = f"{columna_excel(num_col)}{num_fila}"
                    if isinstance(valor, (int, float)) and not isinstance(valor, bool):
                        celda = ET.SubElement(fila, etiqueta("c"), r=referencia)
                        ET.SubElement(celda, etiqueta("v")).text = str(valor)
                    else:
                        celda = ET.SubElement(fila, etiqueta("c"), r=referencia, t="inlineStr")
                        ET.SubElement(ET.SubElement(celda, etiqueta("is")), etiqueta("t")).text = str(valor)
            archivo.writestr(f"xl/worksheets/sheet{i}.xml", ET.tostring(hoja, encoding="utf-8", xml_declaration=True))

        relaciones = ET.Element(f"{{{pkg_ns}}}Relationships")
        for i in range(1, len(hojas) + 1):
            ET.SubElement(relaciones, f"{{{pkg_ns}}}Relationship", Id=f"rId{i}", Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet", Target=f"worksheets/sheet{i}.xml")
        archivo.writestr("xl/_rels/workbook.xml.rels", ET.tostring(relaciones, encoding="utf-8", xml_declaration=True))
        archivo.writestr("xl/workbook.xml", ET.tostring(libro, encoding="utf-8", xml_declaration=True))
    contenido.seek(0)
    return contenido


@app.route("/api/reportes/estacionamiento/excel", methods=["GET"])
@rol_requerido("administrador")
def descargar_reporte_excel():
    respuesta = reporte_estacionamiento.__wrapped__()
    if isinstance(respuesta, tuple):
        datos_respuesta, estado = respuesta
        if estado != 200:
            return datos_respuesta, estado
        registros = datos_respuesta.get_json()
    else:
        registros = respuesta.get_json()

    def segundos(duracion):
        try:
            texto = str(duracion)
            segmentos = texto.split(",")
            dias = 0
            reloj = segmentos[0]
            if len(segmentos) > 1 and "day" in segmentos[0]:
                dias = int(segmentos[0].split()[0])
                reloj = segmentos[1].strip()
            partes = reloj.split(":")
            return dias * 86400 + int(partes[0]) * 3600 + int(partes[1]) * 60 + float(partes[2])
        except (ValueError, IndexError, TypeError):
            return 0

    empleados = {}
    puestos = {}
    duraciones = []
    visitantes = 0
    activos = 0
    for registro in registros:
        if registro["tipo"] == "Visitante":
            visitantes += 1
        else:
            empleado = empleados.setdefault(registro["nombre"], {"visitas": 0, "segundos": 0})
            empleado["visitas"] += 1
        puesto = puestos.setdefault(registro["puesto"], {"visitas": 0, "empleados": {}})
        puesto["visitas"] += 1
        if registro["tipo"] == "Empleado":
            puesto["empleados"][registro["nombre"]] = puesto["empleados"].get(registro["nombre"], 0) + 1
        if not registro["fecha_salida"]:
            activos += 1
        else:
            tiempo = segundos(registro["duracion"])
            duraciones.append(tiempo)
            if registro["tipo"] == "Empleado":
                empleados[registro["nombre"]]["segundos"] += tiempo
    puesto_top = max(puestos.items(), key=lambda elemento: elemento[1]["visitas"], default=("—", {"visitas": 0}))[0]
    empleado_top = max(empleados.items(), key=lambda elemento: elemento[1]["visitas"], default=("—", {"visitas": 0}))
    promedio = sum(duraciones) / len(duraciones) if duraciones else 0
    formato = lambda total: f"{int(total // 3600)} h {int((total % 3600) // 60)} min"

    resumen = [["Indicador", "Resultado"], ["Entradas en el periodo", len(registros)], ["Entradas activas", activos], ["Visitantes", visitantes], ["Puesto más usado", puesto_top], ["Usos del puesto líder", puestos.get(puesto_top, {}).get("visitas", 0)], ["Promedio de estadía completada", formato(promedio) if duraciones else "Sin salidas registradas"], ["Empleado con más visitas", empleado_top[0]], ["Visitas del empleado líder", empleado_top[1]["visitas"]]]
    filas_puestos = [["Puesto", "Subsuelo", "Entradas", "Empleado que más lo usa", "Usos del empleado", "Tiempo completado del empleado"]]
    for codigo, datos in sorted(puestos.items()):
        usos_empleado = {}
        for r in registros:
            if r["puesto"] == codigo and r["tipo"] == "Empleado":
                item = usos_empleado.setdefault(r["nombre"], {"usos": 0, "segundos": 0})
                item["usos"] += 1
                if r["fecha_salida"]:
                    item["segundos"] += segundos(r["duracion"])
        lider = max(usos_empleado.items(), key=lambda elemento: elemento[1]["usos"], default=("—", {"usos": 0, "segundos": 0}))
        piso = next((r["subsuelo"] for r in registros if r["puesto"] == codigo), "")
        filas_puestos.append([codigo, piso, datos["visitas"], lider[0], lider[1]["usos"], formato(lider[1]["segundos"])])
    filas_empleados = [["Empleado", "Entradas", "Tiempo total completado", "Promedio completado"]]
    for nombre, datos in sorted(empleados.items(), key=lambda elemento: elemento[1]["visitas"], reverse=True):
        tiempos = [segundos(r["duracion"]) for r in registros if r["nombre"] == nombre and r["tipo"] == "Empleado" and r["fecha_salida"]]
        filas_empleados.append([nombre, datos["visitas"], formato(datos["segundos"]), formato(datos["segundos"] / len(tiempos)) if tiempos else "Sin salidas"])
    filas_registros = [["ID", "Tipo", "Nombre", "Puesto", "Subsuelo", "Entrada", "Salida", "Duración (segundos, sumable)", "Duración (HH:MM:SS)", "Días"]]
    filas_registros.extend([[r["id_registro"], r["tipo"], r["nombre"], r["puesto"], r["subsuelo"], r["fecha_entrada"], r["fecha_salida"] or "Activa", r["duracion_segundos"], r["duracion"], r["dias_uso"]] for r in registros])
    libro = _crear_archivo_xlsx([("Resumen", resumen), ("Puestos", filas_puestos), ("Empleados", filas_empleados), ("Registros", filas_registros)])
    return send_file(libro, mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", as_attachment=True, download_name=f"reporte_parqueadero_{date.today().isoformat()}.xlsx")


if __name__ == "__main__":
    modo_debug = os.getenv("FLASK_DEBUG", "1") == "1"
    if not modo_debug or os.environ.get("WERKZEUG_RUN_MAIN") == "true":
        threading.Thread(target=ejecutar_escalador_alertas_salida, daemon=True).start()
    app.run(host="0.0.0.0", port=5000, debug=modo_debug)
