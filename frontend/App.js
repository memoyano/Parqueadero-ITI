import React, { useEffect, useRef, useState } from 'react';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StatusBar,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  Image,
  useWindowDimensions,
  ActivityIndicator,
  Alert,
  Modal,
  Keyboard,
  Vibration,
  AppState,
  BackHandler,
} from 'react-native';

import { styles } from './styles';

// Direcciones conocidas de la computadora en cada red. En móvil se prueba
// primero la última que respondió y luego la alternativa.
const API_URLS = Platform.OS === 'web'
  ? ['http://localhost:5000/api']
  : ['http://192.168.1.31:5000/api', 'http://172.31.242.181:5000/api'];
let API_URL = API_URLS[0];
// Identificador de la tarea GPS y del canal de notificaciones de salida en Android.
const TAREA_UBICACION_SALIDA = 'parqueadero-alerta-salida';
const CANAL_ALERTAS_SALIDA = 'alertas-salida-v2';
// Claves locales para recuperar el seguimiento y la autorización limitada a la entrada activa.
const CLAVE_ESTADO_SALIDA = 'parqueadero:estado-alerta-salida';
const CLAVE_TOKEN_SEGUIMIENTO = 'parqueadero:token-seguimiento';
const CLAVE_SESION_USUARIO = 'parqueadero:sesion-usuario';
// Parámetros ajustables del control de salida: distancia, precisión, cantidad de lecturas y minutos.
const RADIO_SALIDA_M = 100;
const PRECISION_MAX_SALIDA_M = 50;
const MUESTRAS_FUERA_REQUERIDAS = 2;
const MUESTRAS_DENTRO_REQUERIDAS = 2;
const RECORDATORIOS_USUARIO_MIN = [3, 6];
let manejarActualizacionGPS = null;
let manejarRespuestaNotificacionSalida = null;

if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
}

async function registrarDispositivoPush(accessToken, rol) {
  if (Platform.OS === 'web') return false;
  try {
    const canal = rol?.toLowerCase() === 'administrador' ? 'alertas-salida-admin' : CANAL_ALERTAS_SALIDA;
    if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync(canal, {
      name: rol?.toLowerCase() === 'administrador' ? 'Alertas administrativas del parqueadero' : 'Avisos de salida del parqueadero',
      importance: Notifications.AndroidImportance.MAX,
      sound: 'default', enableVibrate: true, vibrationPattern: [0, 500, 200, 500],
    });
    const actuales = await Notifications.getPermissionsAsync();
    const permiso = actuales.status === 'granted' ? actuales : await Notifications.requestPermissionsAsync();
    if (permiso.status !== 'granted') {
      console.warn('[Push] Permiso de notificaciones denegado; este teléfono no recibirá avisos remotos.');
      return false;
    }
    const projectId = Constants.expoConfig?.extra?.eas?.projectId || Constants.easConfig?.projectId;
    if (!projectId) {
      console.warn('[Push] Falta el projectId de EAS; no se pudo registrar este teléfono.');
      return false;
    }
    const push = await Notifications.getExpoPushTokenAsync({ projectId });
    const respuesta = await fetchAPI('/notificaciones/dispositivo', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({ expo_push_token: push.data }),
    });
    if (!respuesta.ok) throw new Error('Flask respondió HTTP ' + respuesta.status + ' al registrar el teléfono');
    console.info('[Push] Teléfono registrado para alertas del rol ' + rol + '.');
    return true;
  } catch (error) {
    console.warn('[Push] No se pudo registrar el teléfono para alertas remotas:', error?.message || error);
    return false;
  }
}

// Configura el canal audible/vibratorio y solicita permiso para avisos locales.
async function prepararAlertasSalida() {
  if (Platform.OS === 'web') return false;
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(CANAL_ALERTAS_SALIDA, {
      name: 'Alertas de salida del parqueadero',
      importance: Notifications.AndroidImportance.MAX,
      sound: 'default',
      enableVibrate: true,
      vibrationPattern: [0, 500, 200, 500],
    });
  }
  const actual = await Notifications.getPermissionsAsync();
  const permiso = actual.status === 'granted'
    ? actual
    : await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowSound: true, allowBadge: false },
    });
  return permiso.status === 'granted';
}

const numeroONulo = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

let colaEstadoSalida = Promise.resolve();
function enSerie(tarea) {
  const resultado = colaEstadoSalida.then(tarea);
  colaEstadoSalida = resultado.catch(() => {});
  return resultado;
}

async function fetchConTiempo(url, opciones, ms = 8000) {
  const control = new AbortController();
  const temporizador = setTimeout(() => control.abort(), ms);
  try {
    return await fetch(url, { ...opciones, signal: control.signal });
  } finally {
    clearTimeout(temporizador);
  }
}

// Prueba las direcciones guardadas y conserva la que respondió para la próxima solicitud.
async function fetchAPI(ruta, opciones = {}, ms = 8000) {
  const direcciones = [API_URL, ...API_URLS.filter((url) => url !== API_URL)];
  let ultimoError = null;
  for (const base of direcciones) {
    try {
      await fetchConTiempo(`${base}/estado`, {}, 1500);
      API_URL = base;
      const respuesta = await fetchConTiempo(
        `${base}${ruta}`,
        opciones,
        ms,
      );
      return respuesta;
    } catch (error) {
      ultimoError = error;
    }
  }
  throw ultimoError || new Error('No se pudo conectar con el backend.');
}

// Crea el estado inicial que se conserva en el teléfono durante una entrada activa.
function nuevoEstadoSalida(idRegistro, idUsuario, latitud, longitud) {
  return {
    idRegistro: Number(idRegistro), idUsuario: Number(idUsuario),
    muestrasFuera: 0, muestrasDentro: 0, alertaEmitida: false, secuenciaIniciada: false,
    notificacionesEnviadas: 0, confirmacionPendiente: false, respuestaRecibida: false,
    idAlertaServidor: null, ultimaAlertaMs: 0,
    latitudEntrada: numeroONulo(latitud), longitudEntrada: numeroONulo(longitud),
  };
}

// Define el título, texto y datos que verá el usuario en cada alerta.
function contenidoAlertaSalida(numero, idRegistro, distancia) {
  const textos = {
    1: ['¿Sigues estacionado o ya saliste?', `Estás a ${Math.round(distancia)} m del parqueadero. Confirma tu situación.`],
    2: ['Aún falta tu confirmación', '¿Sigues estacionado o ya saliste? Responde en la app.'],
    3: ['Último aviso', 'Confirma si sigues estacionado o ya saliste; de lo contrario se notificará al administrador.'],
  };
  const [title, body] = textos[numero];
  return {
    title, body, sound: 'default', vibrate: [0, 500, 200, 500],
    data: { tipo: 'alerta_salida_usuario', idRegistro: String(idRegistro), numeroAlerta: numero },
  };
}

// Programa el aviso inmediato y los recordatorios de RECORDATORIOS_USUARIO_MIN.
async function iniciarSecuenciaAlertasSalida(distancia, idRegistro) {
  if (Platform.OS === 'web') return;
  try {
    const permiso = await Notifications.getPermissionsAsync();
    if (permiso.status !== 'granted') {
      Vibration.vibrate([0, 500, 200, 500]);
      return false;
    }
    const canal = Platform.OS === 'android' ? { channelId: CANAL_ALERTAS_SALIDA } : {};
    const programadas = [];
    const idInicial = await Notifications.scheduleNotificationAsync({
      identifier: `salida-${idRegistro}-1`,
      content: contenidoAlertaSalida(1, idRegistro, distancia),
      trigger: Platform.OS === 'android' ? canal : null,
    });
    programadas.push({ id: idInicial, numero: 1, momento: 'inmediata' });

    for (const [i, minutos] of RECORDATORIOS_USUARIO_MIN.entries()) {
      const numero = i + 2;
      const id = await Notifications.scheduleNotificationAsync({
        identifier: `salida-${idRegistro}-${numero}`,
        content: contenidoAlertaSalida(numero, idRegistro, distancia),
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
          seconds: minutos * 60,
          repeats: false,
          ...canal,
        },
      });
      programadas.push({ id, numero, segundos: minutos * 60 });
    }
    console.info('[Alertas de salida] Secuencia aceptada por el sistema:', { idRegistro, permiso: permiso.status, programadas });
    return true;
  } catch (error) {
    Vibration.vibrate([0, 500, 200, 500]);
    console.warn('No se pudo programar la secuencia de alertas de salida:', error);
    return false;
  }
}

// Cancela los avisos futuros y quita los avisos visibles de esta entrada.
async function cancelarSecuenciaAlertasUsuario(idRegistro) {
  const claveRegistro = String(idRegistro);
  await AsyncStorage.removeItem(`parqueadero:secuencia-salida:${idRegistro}`);
  if (Platform.OS === 'web') return;
  await Notifications.cancelScheduledNotificationAsync(`salida-${claveRegistro}-1`).catch(() => {});
  for (let numero = 1; numero <= 3; numero += 1) {
    await Notifications.dismissNotificationAsync(`salida-${claveRegistro}-${numero}`).catch(() => {});
    await Notifications.cancelScheduledNotificationAsync(`salida-${claveRegistro}-${numero}`).catch(() => {});
  }
  const programadas = await Notifications.getAllScheduledNotificationsAsync();
  await Promise.all(programadas
    .filter((notificacion) =>
      notificacion.content?.data?.tipo === 'alerta_salida_usuario'
      && String(notificacion.content?.data?.idRegistro) === claveRegistro
    )
    .map((notificacion) => Notifications.cancelScheduledNotificationAsync(notificacion.identifier)));
}

// Calcula en metros la distancia entre dos coordenadas con la fórmula de Haversine.
function distanciaAlPunto(latitude, longitude, puntoReferencia) {
  const rad = (valor) => (valor * Math.PI) / 180;
  const lat1 = rad(puntoReferencia.latitude);
  const lat2 = rad(latitude);
  const deltaLat = lat2 - lat1;
  const deltaLon = rad(longitude - puntoReferencia.longitude);
  const a = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(
    Math.sqrt(Math.min(1, a)),
    Math.sqrt(Math.max(0, 1 - a))
  );
}

async function leerTokenSeguimiento() {
  return AsyncStorage.getItem(CLAVE_TOKEN_SEGUIMIENTO);
}
async function guardarTokenSeguimiento(token) {
  if (token) await AsyncStorage.setItem(CLAVE_TOKEN_SEGUIMIENTO, token);
}
async function borrarTokenSeguimiento() {
  await AsyncStorage.removeItem(CLAVE_TOKEN_SEGUIMIENTO);
}

// Guarda en Flask que el GPS detectó al empleado fuera del radio permitido.
async function registrarAlertaEnServidor(idRegistro, idUsuario) {
  try {
    const token = await leerTokenSeguimiento();
    if (!token) return null;
    const respuesta = await fetchAPI('/estacionamiento/alerta-salida', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Monitor-Token': token },
      body: JSON.stringify({ id_registro: Number(idRegistro), id_usuario: Number(idUsuario) }),
    });
    return respuesta.ok ? (await respuesta.json()).id_alerta : null;
  } catch (error) {
    console.warn('No se pudo sincronizar la alerta con el servidor:', error);
    return null;
  }
}

async function notificarRegresoAlRadio() {
  try {
    const token = await leerTokenSeguimiento();
    if (!token) return;
    await fetchAPI('/estacionamiento/alerta-salida/respuesta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Monitor-Token': token },
      body: JSON.stringify({ respuesta: 'regreso' }),
    });
  } catch (error) {
    console.warn('No se pudo registrar el regreso al radio:', error);
  }
}

function procesarUbicacionSalida(posicion, idRegistro, idUsuario, puntoReferencia) {
  return enSerie(() => procesarUbicacionSalidaInterno(posicion, idRegistro, idUsuario, puntoReferencia));
}

// Valida precisión/distancia y activa o cancela la secuencia de avisos según las lecturas.
async function procesarUbicacionSalidaInterno(posicion, idRegistro, idUsuario, puntoReferencia) {
  const { latitude, longitude, accuracy } = posicion.coords || {};
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    manejarActualizacionGPS?.({ estado: 'sin-lectura' });
    return;
  }
  const precision = Number.isFinite(accuracy) ? Number(accuracy) : null;
  const guardado = await AsyncStorage.getItem(CLAVE_ESTADO_SALIDA);
  let estado = guardado ? JSON.parse(guardado) : null;
  if (!estado || Number(estado.idRegistro) !== Number(idRegistro)) {
    estado = nuevoEstadoSalida(idRegistro, idUsuario, puntoReferencia?.latitude, puntoReferencia?.longitude);
  }
  estado.latitudEntrada = numeroONulo(puntoReferencia?.latitude) ?? numeroONulo(estado.latitudEntrada);
  estado.longitudEntrada = numeroONulo(puntoReferencia?.longitude) ?? numeroONulo(estado.longitudEntrada);
  if (estado.latitudEntrada == null || estado.longitudEntrada == null) {
    manejarActualizacionGPS?.({ estado: 'sin-centro' });
    return;
  }

  const distancia = distanciaAlPunto(latitude, longitude, {
    latitude: estado.latitudEntrada, longitude: estado.longitudEntrada,
  });
  const lecturaFiable = precision != null && precision <= PRECISION_MAX_SALIDA_M;
  let emitirAlerta = false;

  if (distancia > RADIO_SALIDA_M) {
    estado.muestrasDentro = 0;
    if (lecturaFiable) estado.muestrasFuera = (estado.muestrasFuera || 0) + 1;
    if (estado.muestrasFuera >= MUESTRAS_FUERA_REQUERIDAS && !estado.respuestaRecibida) {
      if (!estado.secuenciaIniciada) {
        const secuenciaProgramada = await iniciarSecuenciaAlertasSalida(distancia, idRegistro);
        if (secuenciaProgramada) {
          estado.secuenciaIniciada = true;
          estado.alertaEmitida = true;
          estado.confirmacionPendiente = true;
          estado.notificacionesEnviadas = 1;
          estado.ultimaAlertaMs = Date.now();
          emitirAlerta = true;
        }
      }
      if (estado.secuenciaIniciada && !estado.idAlertaServidor) {
        estado.idAlertaServidor = await registrarAlertaEnServidor(idRegistro, idUsuario);
      }
    }
  } else {
    estado.muestrasFuera = 0;
    if (lecturaFiable) estado.muestrasDentro = (estado.muestrasDentro || 0) + 1;
    if (estado.muestrasDentro >= MUESTRAS_DENTRO_REQUERIDAS) {
      if (estado.secuenciaIniciada || estado.alertaEmitida) {
        await cancelarSecuenciaAlertasUsuario(idRegistro);
        if (!estado.respuestaRecibida) await notificarRegresoAlRadio();
        Object.assign(estado, {
          alertaEmitida: false, secuenciaIniciada: false, confirmacionPendiente: false,
          respuestaRecibida: false, idAlertaServidor: null, notificacionesEnviadas: 0, ultimaAlertaMs: 0,
        });
      }
      estado.muestrasDentro = 0;
    }
  }
  await AsyncStorage.setItem(CLAVE_ESTADO_SALIDA, JSON.stringify(estado));
  manejarActualizacionGPS?.({
    estado: distancia > RADIO_SALIDA_M ? 'fuera-radio' : 'dentro-radio',
    distancia: Math.round(distancia),
    precision: precision == null ? null : Math.round(precision),
    alerta: emitirAlerta,
  });
}

// Registra el callback raíz que recibe puntos GPS mientras la aplicación está minimizada.
if (Platform.OS !== 'web' && !TaskManager.isTaskDefined(TAREA_UBICACION_SALIDA)) {
  TaskManager.defineTask(TAREA_UBICACION_SALIDA, async ({ data, error }) => {
    if (error) {
      console.warn('Falló la tarea GPS en segundo plano:', error);
      return;
    }
    const ubicaciones = [...(data?.locations || [])].sort((a, b) =>
      Number(a.timestamp || 0) - Number(b.timestamp || 0)
    );
    for (const posicion of ubicaciones) {
      try {
        const guardado = await AsyncStorage.getItem(CLAVE_ESTADO_SALIDA);
        if (!guardado) return;
        const estado = JSON.parse(guardado);
        await procesarUbicacionSalida(posicion, estado.idRegistro, estado.idUsuario, {
          latitude: estado.latitudEntrada,
          longitude: estado.longitudEntrada,
        });
      } catch (errorProcesamiento) {
        console.warn('No se pudo procesar la ubicación en segundo plano:', errorProcesamiento);
      }
    }
  });
}

// Pide permisos e inicia el servicio GPS persistente de ubicación en segundo plano.
async function iniciarSeguimientoEnSegundoPlano(entrada) {
  if (Platform.OS === 'web') return false;
  if (!await TaskManager.isAvailableAsync()) {
    manejarActualizacionGPS?.({ estado: 'tarea-no-disponible' });
    return false;
  }
  if (!await prepararAlertasSalida()) {
    manejarActualizacionGPS?.({ estado: 'sin-permiso-notificaciones' });
    return false;
  }
  const permisoPrimerPlano = await Location.getForegroundPermissionsAsync();
  if (permisoPrimerPlano.status !== 'granted') {
    manejarActualizacionGPS?.({ estado: 'sin-permiso' });
    return false;
  }

  let permisoSegundoPlano = await Location.getBackgroundPermissionsAsync();
  if (permisoSegundoPlano.status !== 'granted') {
    permisoSegundoPlano = await Location.requestBackgroundPermissionsAsync();
  }
  if (permisoSegundoPlano.status !== 'granted') {
    manejarActualizacionGPS?.({ estado: 'sin-permiso-segundo-plano' });
    return false;
  }

  const guardado = await AsyncStorage.getItem(CLAVE_ESTADO_SALIDA);
  let estado = guardado ? JSON.parse(guardado) : null;
  if (!estado || Number(estado.idRegistro) !== Number(entrada.id_registro)) {
    estado = nuevoEstadoSalida(
      entrada.id_registro,
      entrada.id_usuario,
      entrada.latitud_entrada,
      entrada.longitud_entrada
    );
  }
  estado.idRegistro = Number(entrada.id_registro);
  estado.idUsuario = Number(entrada.id_usuario);
  estado.latitudEntrada = numeroONulo(entrada.latitud_entrada) ?? estado.latitudEntrada;
  estado.longitudEntrada = numeroONulo(entrada.longitud_entrada) ?? estado.longitudEntrada;
  await AsyncStorage.setItem(CLAVE_ESTADO_SALIDA, JSON.stringify(estado));

  if (await Location.hasStartedLocationUpdatesAsync(TAREA_UBICACION_SALIDA)) {
    await Location.stopLocationUpdatesAsync(TAREA_UBICACION_SALIDA);
  }
  await Location.startLocationUpdatesAsync(TAREA_UBICACION_SALIDA, {
    accuracy: Location.Accuracy.High,
    timeInterval: 5000,
    distanceInterval: 5,
    pausesUpdatesAutomatically: false,
    showsBackgroundLocationIndicator: true,
    activityType: Location.ActivityType.AutomotiveNavigation,
    foregroundService: {
      notificationTitle: 'PARQUEADERO está monitoreando la salida',
      notificationBody: 'Recibirás una alerta al alejarte más de 100 m del parqueadero.',
      killServiceOnDestroy: false,
    },
  });
  const iniciado = await Location.hasStartedLocationUpdatesAsync(TAREA_UBICACION_SALIDA);
  if (!iniciado) manejarActualizacionGPS?.({ estado: 'servicio-no-iniciado' });
  return iniciado;
}

async function confirmarSigoDentro(idRegistro, idUsuario) {
  try {
    const monitorToken = await leerTokenSeguimiento();
    if (!monitorToken) throw new Error('No está disponible el permiso de seguimiento.');
    const respuesta = await fetchAPI('/estacionamiento/alerta-salida/respuesta', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Monitor-Token': monitorToken },
      body: JSON.stringify({ respuesta: 'permanece' }),
    });
    const datos = await respuesta.json().catch(() => ({}));
    if (!respuesta.ok) {
      throw new Error(datos.error || `Flask respondió HTTP ${respuesta.status}.`);
    }
    await cancelarSecuenciaAlertasUsuario(idRegistro);
    await enSerie(async () => {
      const guardado = await AsyncStorage.getItem(CLAVE_ESTADO_SALIDA);
      const estado = guardado ? JSON.parse(guardado) : {};
      await AsyncStorage.setItem(CLAVE_ESTADO_SALIDA, JSON.stringify({
        ...estado, idRegistro: Number(idRegistro), idUsuario: Number(idUsuario),
        alertaEmitida: true, secuenciaIniciada: true, confirmacionPendiente: false,
        respuestaRecibida: true, ultimaAlertaMs: Date.now(),
      }));
    });
    return true;
  } catch (error) {
    console.warn('No se pudo guardar la confirmación del empleado:', error);
    return false;
  }
}
async function detenerSeguimientoUbicacion() {
  try {
    if (Platform.OS !== 'web'
      && await Location.hasStartedLocationUpdatesAsync(TAREA_UBICACION_SALIDA)) {
      await Location.stopLocationUpdatesAsync(TAREA_UBICACION_SALIDA);
    }
    await AsyncStorage.removeItem(CLAVE_ESTADO_SALIDA);
    await borrarTokenSeguimiento();
  } catch (error) {
    console.warn('No se pudo detener el seguimiento GPS:', error);
  }
}

export default function App() {
  const { width } = useWindowDimensions();
  const esMovil = width < 700;

  const [correo, setCorreo] = useState('');
  const [password, setPassword] = useState('');
  const [mostrarPassword, setMostrarPassword] = useState(false);
  const [tecladoVisible, setTecladoVisible] = useState(false);
  const [sesion, setSesion] = useState(null);
  const [pantalla, setPantalla] = useState('inicio');
  const [puestos, setPuestos] = useState([]);
  const [puestoSeleccionado, setPuestoSeleccionado] = useState(null);
  const [usuarios, setUsuarios] = useState([]);
  const [usuariosGestion, setUsuariosGestion] = useState([]);
  const [filtroUsuarios, setFiltroUsuarios] = useState('');
  const [usuarioEditando, setUsuarioEditando] = useState(null);
  const [primerNombreUsuario, setPrimerNombreUsuario] = useState('');
  const [segundoNombreUsuario, setSegundoNombreUsuario] = useState('');
  const [primerApellidoUsuario, setPrimerApellidoUsuario] = useState('');
  const [segundoApellidoUsuario, setSegundoApellidoUsuario] = useState('');
  const [cargoUsuario, setCargoUsuario] = useState('');
  const [correoUsuario, setCorreoUsuario] = useState('');
  const [telefonoUsuario, setTelefonoUsuario] = useState('');
  const [placaUsuario, setPlacaUsuario] = useState('');
  const [passwordUsuario, setPasswordUsuario] = useState('');
  const [usuarioParaTransferir, setUsuarioParaTransferir] = useState(null);
  const [usuarioSeleccionado, setUsuarioSeleccionado] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [tipoEntradaAdmin, setTipoEntradaAdmin] = useState('empleado');
  const [nombreVisitante, setNombreVisitante] = useState('');
  const [activosAdmin, setActivosAdmin] = useState([]);
  const [registroReubicando, setRegistroReubicando] = useState(null);
  const [reportes, setReportes] = useState([]);
  const [alertasSalidaAdmin, setAlertasSalidaAdmin] = useState([]);
  const alertasAdminVistas = useRef(new Set());
  const [fechaDesdeReporte, setFechaDesdeReporte] = useState('');
  const [fechaHastaReporte, setFechaHastaReporte] = useState('');
  const [fechaCalendarioAbierta, setFechaCalendarioAbierta] = useState(null);
  const [mesCalendario, setMesCalendario] = useState(() => { const hoy = new Date(); return new Date(hoy.getFullYear(), hoy.getMonth(), 1); });
  const [entradaActivaEmpleado, setEntradaActivaEmpleado] = useState(null);
  const [mostrarConfirmacionSalidaGPS, setMostrarConfirmacionSalidaGPS] = useState(false);
  const [estadoSeguimientoGPS, setEstadoSeguimientoGPS] = useState('sin-entrada');
  const [distanciaGPSSalida, setDistanciaGPSSalida] = useState(null);
  const [precisionGPSSalida, setPrecisionGPSSalida] = useState(null);
  const muestrasFueraRadio = useRef(0);
  const alertaSalidaMostrada = useRef(false);
  const [configFilas, setConfigFilas] = useState([]);
  const [subsueloNuevo, setSubsueloNuevo] = useState('1');
  const [filaNueva, setFilaNueva] = useState('1');
  const [capacidadNueva, setCapacidadNueva] = useState('3');

  // Intercepta el botón/gesto atrás de Android para regresar desde una sección al menú principal.
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const suscripcion = BackHandler.addEventListener('hardwareBackPress', () => {
      if (pantalla !== 'inicio') {
        setPantalla('inicio');
        return true;
      }
      return false;
    });
    return () => suscripcion.remove();
  }, [pantalla]);

  // Guarda cada pantalla en el historial del navegador para que la flecha atrás
  // regrese a la vista anterior de la aplicación cuando se usa en la web.
  const navegacionWebDesdeAtras = useRef(false);
  const historialWebInicializado = useRef(false);
  const pantallaActualWeb = useRef(pantalla);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return undefined;

    window.history.replaceState(
      { ...window.history.state, parqueadero: true, pantalla: 'inicio' },
      '',
      window.location.href
    );

    const alRetrocederEnWeb = (evento) => {
      if (evento.state?.parqueadero) {
        const pantallaAnterior = evento.state.pantalla || 'inicio';
        if (pantallaAnterior !== pantallaActualWeb.current) {
          navegacionWebDesdeAtras.current = true;
          setPantalla(pantallaAnterior);
        }
      }
    };

    window.addEventListener('popstate', alRetrocederEnWeb);
    return () => window.removeEventListener('popstate', alRetrocederEnWeb);
  }, []);

  useEffect(() => {
    pantallaActualWeb.current = pantalla;
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    if (!historialWebInicializado.current) {
      historialWebInicializado.current = true;
      return;
    }
    if (navegacionWebDesdeAtras.current) {
      navegacionWebDesdeAtras.current = false;
      return;
    }
    window.history.pushState(
      { parqueadero: true, pantalla },
      '',
      window.location.href
    );
  }, [pantalla]);

  useEffect(() => {
    // Las notificaciones nativas no están disponibles en la web.
    if (Platform.OS === 'web') return undefined;
    const procesarRecepcion = (notificacion) => {
      const datos = notificacion?.request?.content?.data || {};
      if (datos.tipo === 'alerta_salida_usuario') manejarRespuestaNotificacionSalida?.();
    };
    const procesarPulsacion = (notificacion) => {
      const datos = notificacion?.request?.content?.data || {};
      if (datos.tipo === 'alerta_salida_usuario') {
        manejarRespuestaNotificacionSalida?.();
      } else if (datos.id_alerta != null && sesion?.rol?.toLowerCase() === 'administrador') {
        setTipoEntradaAdmin('empleado');
        void consultarPuestos();
      }
    };
    const alRecibir = Notifications.addNotificationReceivedListener(procesarRecepcion);
    const alPulsar = Notifications.addNotificationResponseReceivedListener((respuesta) =>
      procesarPulsacion(respuesta.notification)
    );
    Notifications.getLastNotificationResponseAsync().then((respuesta) => {
      if (respuesta) procesarPulsacion(respuesta.notification);
    });
    return () => {
      alRecibir.remove();
      alPulsar.remove();
    };
  }, [sesion?.access_token, sesion?.rol]);

  useEffect(() => {
    const mostrar = Keyboard.addListener('keyboardDidShow', () => setTecladoVisible(true));
    const ocultar = Keyboard.addListener('keyboardDidHide', () => setTecladoVisible(false));
    return () => {
      mostrar.remove();
      ocultar.remove();
    };
  }, []);

  useEffect(() => {
    if (sesion?.rol?.toLowerCase() !== 'administrador') {
      setAlertasSalidaAdmin([]);
      alertasAdminVistas.current = new Set();
      return undefined;
    }
    let activo = true;
    const consultarAlertasAdmin = async () => {
      try {
        const respuesta = await fetchAPI('/alertas-salida', {
          headers: { Authorization: `Bearer ${sesion.access_token}` },
        });
        if (!respuesta.ok) return;
        const nuevas = await respuesta.json();
        if (!activo || !Array.isArray(nuevas)) return;
        const recienLlegadas = nuevas.filter((alerta) => !alertasAdminVistas.current.has(Number(alerta.id_alerta)));
        nuevas.forEach((alerta) => alertasAdminVistas.current.add(Number(alerta.id_alerta)));
        setAlertasSalidaAdmin(nuevas);
        if (recienLlegadas.length) {
          const primera = recienLlegadas[0];
          if (Platform.OS === 'web' && typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission === 'granted') {
            new window.Notification('Verificar salida del parqueadero', { body: `${primera.nombre} · puesto ${primera.puesto || '—'}` });
          } else if (Platform.OS !== 'web') {
            await Notifications.scheduleNotificationAsync({
              content: {
                title: 'Verificar salida del parqueadero',
                body: `${primera.nombre} · puesto ${primera.puesto || '—'}`,
                sound: 'default', data: { id_alerta: primera.id_alerta },
              }, trigger: null
            });
          }
        }
      } catch (error) { console.warn('No se pudieron actualizar las alertas del administrador:', error); }
    };
    void consultarAlertasAdmin();
    const intervalo = setInterval(consultarAlertasAdmin, 30000);
    return () => { activo = false; clearInterval(intervalo); };
  }, [sesion?.access_token, sesion?.rol]);

  const marcarAlertaVerificada = async (idAlerta) => {
    try {
      const respuesta = await fetchAPI(`/alertas-salida/${idAlerta}/verificada`, {
        method: 'POST', headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      if (!respuesta.ok) { alert('No se pudo cerrar la alerta.'); return; }
      setAlertasSalidaAdmin((actuales) => actuales.filter((alerta) => Number(alerta.id_alerta) !== Number(idAlerta)));
    } catch (error) { alert('No se pudo conectar con Flask para actualizar la alerta.'); }
  };

  const consultarMiEntrada = async (token) => {
    try {
      const respuesta = await fetchAPI('/estacionamiento/mi-entrada', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (respuesta.ok) {
        const entrada = await respuesta.json();
        setEntradaActivaEmpleado(entrada);
        if (entrada?.token_seguimiento) await guardarTokenSeguimiento(entrada.token_seguimiento);
        if (!entrada) await detenerSeguimientoUbicacion();
      }
    } catch (error) {
      console.warn('No se pudo consultar la entrada activa para el aviso GPS:', error);
    }
  };

  // Restaura la sesión guardada cuando se recarga la web o se vuelve a abrir la app.
  useEffect(() => {
    let cancelado = false;
    const restaurarSesion = async () => {
      try {
        const guardada = await AsyncStorage.getItem(CLAVE_SESION_USUARIO);
        if (!guardada || cancelado) return;
        const sesionGuardada = JSON.parse(guardada);
        if (!sesionGuardada?.access_token) {
          await AsyncStorage.removeItem(CLAVE_SESION_USUARIO);
          return;
        }
        setSesion(sesionGuardada);
        setPantalla('inicio');
        if (sesionGuardada.rol?.toLowerCase() === 'empleado') {
          void consultarMiEntrada(sesionGuardada.access_token);
        }
      } catch (error) {
        console.warn('No se pudo restaurar la sesión guardada:', error);
        await AsyncStorage.removeItem(CLAVE_SESION_USUARIO).catch(() => {});
      }
    };
    void restaurarSesion();
    return () => { cancelado = true; };
  }, []);

  // Registra el token push al abrir/restaurar sesión y al volver desde Ajustes de Android.
  useEffect(() => {
    if (Platform.OS === 'web' || !sesion?.access_token) return undefined;
    void registrarDispositivoPush(sesion.access_token, sesion.rol);
    const appStateListener = AppState.addEventListener('change', (estado) => {
      if (estado === 'active') void registrarDispositivoPush(sesion.access_token, sesion.rol);
    });
    return () => appStateListener.remove();
  }, [sesion?.access_token, sesion?.rol]);

  // ---------------- INICIO DE SESIÓN ----------------

  const iniciarSesion = async () => {
    if (!correo.trim() || !password) {
      alert('Por favor, ingresa tu correo y contraseña.');
      return;
    }

    setCargando(true);

    try {
      const respuesta = await fetchAPI('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correo: correo.trim().toLowerCase(),
          password,
        }),
      });

      const datos = await respuesta.json();

      if (!respuesta.ok) {
        alert(
          datos.error ||
          datos.message ||
          'No se pudo iniciar sesión.'
        );
        return;
      }

      if (datos.rol?.toLowerCase() !== 'empleado') await detenerSeguimientoUbicacion();
      const nuevaSesion = {
        id_usuario: datos.id_usuario,
        nombre: datos.nombre,
        correo: datos.correo,
        rol: datos.rol,
        access_token: datos.access_token,
      };
      await AsyncStorage.setItem(CLAVE_SESION_USUARIO, JSON.stringify(nuevaSesion));
      setSesion(nuevaSesion);
      setEntradaActivaEmpleado(null);
      setMostrarConfirmacionSalidaGPS(false);
      if (datos.rol?.toLowerCase() === 'empleado') {
        consultarMiEntrada(datos.access_token);
      }

      setPantalla('inicio');
      setPassword('');
    } catch (error) {
      console.error('Error al iniciar sesión:', error);
      alert('No se pudo conectar con Flask. Verifica que esté encendido.');
    } finally {
      setCargando(false);
    }
  };

  const cerrarSesion = () => {
    void AsyncStorage.removeItem(CLAVE_SESION_USUARIO);
    setSesion(null);
    setEntradaActivaEmpleado(null);
    setMostrarConfirmacionSalidaGPS(false);
    muestrasFueraRadio.current = 0;
    alertaSalidaMostrada.current = false;
    setPantalla('inicio');
    setPuestos([]);
    setPuestoSeleccionado(null);
    setUsuarios([]);
    setUsuarioSeleccionado(null);
    setCorreo('');
    setPassword('');
    setMostrarPassword(false);
  };

  // ---------------- FUNCIONES GENERALES ----------------

  const esAdministrador =
    sesion?.rol?.toLowerCase() === 'administrador';

  // Convierte el número interno de fila a etiqueta alfabética: 1=A, 2=B, ..., 27=AA.
  const letraFila = (numero) => {
    let valor = Number(numero) || 0;
    let letras = '';
    while (valor > 0) {
      valor -= 1;
      letras = String.fromCharCode(65 + (valor % 26)) + letras;
      valor = Math.floor(valor / 26);
    }
    return letras || 'A';
  };

  const tituloPuesto = (puesto) =>
    puesto.codigo ||
    puesto.nombre ||
    `Puesto ${puesto.id_puesto ?? puesto.id ?? ''}`;

  const estadoPuesto = (puesto) =>
    String(
      puesto.estado_puesto ||
      puesto.estado ||
      'sin estado'
    )
      .toLowerCase()
      .trim();

  const estaDisponible = (puesto) =>
    ['disponible', 'libre'].includes(estadoPuesto(puesto));

  const estaOcupado = (puesto) =>
    estadoPuesto(puesto) === 'ocupado';

  const estaInhabilitado = (puesto) =>
    estadoPuesto(puesto) === 'inhabilitado';

  const colorEstado = (puesto) => {
    if (estaDisponible(puesto)) return '#477B5D';
    if (estaOcupado(puesto)) return '#B3133B';
    if (estaInhabilitado(puesto)) return '#374151';
    return '#637487';
  };

  const etiquetaEstado = (puesto) => {
    if (estaDisponible(puesto)) return 'LIBRE';
    if (estaOcupado(puesto)) return 'OCUPADO';
    if (estaInhabilitado(puesto)) return 'INHABILITADO';
    return estadoPuesto(puesto).toUpperCase();
  };

  // ---------------- CONSULTAR PUESTOS ----------------

  const consultarPuestos = async () => {
    if (!sesion?.access_token) {
      alert('La sesión no es válida. Inicia sesión nuevamente.');
      cerrarSesion();
      return;
    }

    setCargando(true);

    try {
      const respuesta = await fetchAPI('/puestos', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${sesion.access_token}`,
        },
      });

      const datos = await respuesta.json();

      if (respuesta.status === 401) {
        alert('La sesión expiró. Inicia sesión nuevamente.');
        cerrarSesion();
        return;
      }

      if (!respuesta.ok) {
        alert(
          datos.error ||
          datos.message ||
          'No se pudieron consultar los puestos.'
        );
        return;
      }

      const lista = Array.isArray(datos) ? datos : datos.puestos;

      if (!Array.isArray(lista)) {
        alert('La respuesta de puestos tiene un formato inesperado.');
        return;
      }

      setPuestos(lista);
      if (esAdministrador) {
        const respuestaUsuarios = await fetchAPI('/usuarios/empleados-activos', {
          headers: { Authorization: `Bearer ${sesion.access_token}` },
        });
        const datosUsuarios = await respuestaUsuarios.json();
        if (!respuestaUsuarios.ok || !Array.isArray(datosUsuarios)) {
          alert(datosUsuarios.error || 'No se pudieron consultar los empleados.');
          return;
        }
        setUsuarios(datosUsuarios);
        setUsuarioSeleccionado(null);
        const [rActivos, rFilas] = await Promise.all([
          fetchAPI('/estacionamiento/activos', { headers: { Authorization: `Bearer ${sesion.access_token}` } }),
          fetchAPI('/configuracion/filas', { headers: { Authorization: `Bearer ${sesion.access_token}` } }),
        ]);
        const [dActivos, dFilas] = await Promise.all([rActivos.json(), rFilas.json()]);
        if (!rActivos.ok || !rFilas.ok) {
          alert(dActivos.error || dFilas.error || 'No se pudo cargar el panel administrativo.');
          return;
        }
        setActivosAdmin(dActivos);
        setConfigFilas(dFilas);
      }
      setPantalla('puestos');
    } catch (error) {
      console.error('Error al consultar puestos:', error);
      alert('No se pudo conectar con el servidor Flask.');
    } finally {
      setCargando(false);
    }
  };

  const abrirCalendarioFecha = (objetivo) => {
    const valor = objetivo === 'desde' ? fechaDesdeReporte : fechaHastaReporte;
    const partes = valor.split('-').map(Number);
    const fechaBase = partes.length === 3 && partes.every(Number.isFinite)
      ? new Date(partes[0], partes[1] - 1, partes[2])
      : new Date();
    setMesCalendario(new Date(fechaBase.getFullYear(), fechaBase.getMonth(), 1));
    setFechaCalendarioAbierta(objetivo);
  };

  const cambiarFechaManual = (objetivo, texto) => {
    const digitos = texto.replace(/\D/g, '').slice(0, 8);
    const fecha = digitos.length > 4
      ? `${digitos.slice(0, 4)}-${digitos.slice(4, 6)}${digitos.length > 6 ? `-${digitos.slice(6, 8)}` : ''}`
      : digitos;
    if (objetivo === 'desde') setFechaDesdeReporte(fecha);
    else setFechaHastaReporte(fecha);
  };

  const seleccionarDiaCalendario = (dia) => {
    const anio = mesCalendario.getFullYear();
    const mes = String(mesCalendario.getMonth() + 1).padStart(2, '0');
    const diaTexto = String(dia).padStart(2, '0');
    const valor = `${anio}-${mes}-${diaTexto}`;
    if (fechaCalendarioAbierta === 'desde') setFechaDesdeReporte(valor);
    else setFechaHastaReporte(valor);
    setFechaCalendarioAbierta(null);
  };

  const renderCalendarioFecha = () => {
    if (!fechaCalendarioAbierta) return null;
    const diasEnMes = new Date(mesCalendario.getFullYear(), mesCalendario.getMonth() + 1, 0).getDate();
    const primerDia = (new Date(mesCalendario.getFullYear(), mesCalendario.getMonth(), 1).getDay() + 6) % 7;
    const espacios = Array.from({ length: primerDia }, (_, indice) => ({ clave: `vacio-${indice}`, dia: null }));
    const dias = Array.from({ length: diasEnMes }, (_, indice) => ({ clave: `dia-${indice + 1}`, dia: indice + 1 }));
    const celdas = [...espacios, ...dias];
    while (celdas.length % 7) celdas.push({ clave: `final-${celdas.length}`, dia: null });
    const valorSeleccionado = fechaCalendarioAbierta === 'desde' ? fechaDesdeReporte : fechaHastaReporte;
    const tituloMes = mesCalendario.toLocaleDateString('es-EC', { month: 'long', year: 'numeric' });

    return (
      <Modal transparent animationType="fade" visible onRequestClose={() => setFechaCalendarioAbierta(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: 20 }}>
          <View style={{ width: '100%', maxWidth: 380, alignSelf: 'center', backgroundColor: '#FFFFFF', borderRadius: 16, padding: 18 }}>
            <Text style={{ color: '#2D4658', fontSize: 18, fontWeight: 'bold', marginBottom: 14 }}>
              Elegir fecha {fechaCalendarioAbierta === 'desde' ? 'desde' : 'hasta'}
            </Text>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <TouchableOpacity onPress={() => setMesCalendario(new Date(mesCalendario.getFullYear(), mesCalendario.getMonth() - 1, 1))} style={{ padding: 8 }}>
                <Text style={{ color: '#2D4658', fontSize: 22 }}>‹</Text>
              </TouchableOpacity>
              <Text style={{ color: '#2D4658', fontSize: 16, fontWeight: 'bold', textTransform: 'capitalize' }}>{tituloMes}</Text>
              <TouchableOpacity onPress={() => setMesCalendario(new Date(mesCalendario.getFullYear(), mesCalendario.getMonth() + 1, 1))} style={{ padding: 8 }}>
                <Text style={{ color: '#2D4658', fontSize: 22 }}>›</Text>
              </TouchableOpacity>
            </View>
            <View style={{ flexDirection: 'row' }}>
              {['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((dia, indice) => (
                <Text key={`semana-${indice}`} style={{ width: '14.28%', textAlign: 'center', color: '#637487', fontWeight: 'bold', paddingVertical: 8 }}>{dia}</Text>
              ))}
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
              {celdas.map((celda) => {
                if (!celda.dia) return <View key={celda.clave} style={{ width: '14.28%', height: 42 }} />;
                const valorDia = `${mesCalendario.getFullYear()}-${String(mesCalendario.getMonth() + 1).padStart(2, '0')}-${String(celda.dia).padStart(2, '0')}`;
                const seleccionado = valorSeleccionado === valorDia;
                return (
                  <TouchableOpacity key={celda.clave} onPress={() => seleccionarDiaCalendario(celda.dia)} style={{ width: '14.28%', height: 42, alignItems: 'center', justifyContent: 'center' }}>
                    <View style={{ width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: seleccionado ? '#2D4658' : 'transparent' }}>
                      <Text style={{ color: seleccionado ? '#FFFFFF' : '#2D4658', fontWeight: seleccionado ? 'bold' : 'normal' }}>{celda.dia}</Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>
            <TouchableOpacity onPress={() => setFechaCalendarioAbierta(null)} style={[styles.botonActualizar, { marginTop: 14, marginBottom: 0 }]}>
              <Text style={styles.textoActualizar}>Cerrar calendario</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    );
  };

  const consultarUsuariosAdmin = async () => {
    if (!esAdministrador || !sesion?.access_token) {
      alert('Solo el administrador puede gestionar las cuentas.');
      return;
    }
    setCargando(true);
    try {
      const respuesta = await fetchAPI('/usuarios', {
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      const datos = await respuesta.json();
      if (respuesta.status === 401) {
        cerrarSesion();
        alert('Tu sesión expiró. Inicia sesión nuevamente.');
        return;
      }
      if (!respuesta.ok || !Array.isArray(datos)) {
        alert(datos.error || 'No se pudieron consultar los usuarios.');
        return;
      }
      setUsuariosGestion(datos);
      setPantalla('usuarios');
    } catch (error) {
      console.error('Error al consultar usuarios:', error);
      alert('No se pudo conectar con Flask.');
    } finally {
      setCargando(false);
    }
  };

  const crearUsuarioAdmin = async () => {
    if (!primerNombreUsuario.trim() || !segundoNombreUsuario.trim() ||
      !primerApellidoUsuario.trim() || !segundoApellidoUsuario.trim() ||
      !cargoUsuario.trim() || !correoUsuario.trim() || !telefonoUsuario.trim() ||
      !placaUsuario.trim() || (!usuarioEditando && !passwordUsuario.trim())) {
      alert('Completa todos los campos obligatorios antes de guardar.');
      return;
    }
    setCargando(true);
    try {
      const respuesta = await fetchAPI(usuarioEditando
        ? `/usuarios/${usuarioEditando.id_usuario}`
        : '/usuarios', {
        method: usuarioEditando ? 'PUT' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sesion.access_token}`,
        },
        body: JSON.stringify({
          primer_nombre: primerNombreUsuario,
          segundo_nombre: segundoNombreUsuario,
          primer_apellido: primerApellidoUsuario,
          segundo_apellido: segundoApellidoUsuario,
          cargo: cargoUsuario,
          correo: correoUsuario,
          telefono: telefonoUsuario,
          placa: placaUsuario,
          ...(passwordUsuario.trim() ? { password: passwordUsuario } : {}),
        }),
      });
      const datos = await respuesta.json();
      if (respuesta.status === 401) {
        cerrarSesion();
        alert('Tu sesión expiró. Inicia sesión nuevamente.');
        return;
      }
      if (!respuesta.ok) {
        alert(datos.error || 'No se pudo crear el usuario.');
        return;
      }
      setPrimerNombreUsuario('');
      setSegundoNombreUsuario('');
      setPrimerApellidoUsuario('');
      setSegundoApellidoUsuario('');
      setCargoUsuario('');
      setCorreoUsuario('');
      setTelefonoUsuario('');
      setPlacaUsuario('');
      setPasswordUsuario('');
      alert(usuarioEditando
        ? `Se actualizaron los datos de ${datos.nombre}.`
        : `Usuario creado: ${datos.nombre}. La cuenta tiene rol de empleado.`);
      setUsuarioEditando(null);
      const consulta = await fetchAPI('/usuarios', {
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      if (consulta.ok) setUsuariosGestion(await consulta.json());
    } catch (error) {
      console.error('Error al crear usuario:', error);
      alert('No se pudo conectar con Flask.');
    } finally {
      setCargando(false);
    }
  };

  const designarAdministrador = async () => {
    if (!usuarioParaTransferir) return;
    setCargando(true);
    try {
      const respuesta = await fetchAPI(`/usuarios/${usuarioParaTransferir.id_usuario}/designar-administrador`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) {
        alert(datos.error || 'No se pudo designar al administrador.');
        return;
      }
      setUsuarioParaTransferir(null);
      const consulta = await fetchAPI('/usuarios', {
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      if (consulta.ok) setUsuariosGestion(await consulta.json());
      alert(`${datos.nuevo_administrador} fue designado como administrador. Debe iniciar sesión nuevamente para aplicar el nuevo rol. Tu cuenta sigue activa.`);
    } catch (error) {
      console.error('Error al designar administrador:', error);
      alert('No se pudo conectar con Flask.');
    } finally {
      setCargando(false);
    }
  };

  const parametrosReporte = () => {
    const parametros = new URLSearchParams();
    if (fechaDesdeReporte.trim()) parametros.set('fecha_desde', fechaDesdeReporte.trim());
    if (fechaHastaReporte.trim()) parametros.set('fecha_hasta', fechaHastaReporte.trim());
    const consulta = parametros.toString();
    return consulta ? `?${consulta}` : '';
  };

  const consultarReportes = async () => {
    if (!esAdministrador || !sesion?.access_token) {
      alert('Solo el administrador puede consultar los reportes.');
      return;
    }
    setCargando(true);
    try {
      const respuesta = await fetchAPI(`/reportes/estacionamiento${parametrosReporte()}`, {
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      const datos = await respuesta.json();
      if (respuesta.status === 401) {
        alert('Tu sesión expiró. Inicia sesión nuevamente.');
        cerrarSesion();
        return;
      }
      if (!respuesta.ok || !Array.isArray(datos)) {
        alert(datos.error || 'No se pudo cargar el reporte.');
        return;
      }
      setReportes(datos);
      setPantalla('reportes');
    } catch (error) {
      console.error('Error al consultar reportes:', error);
      alert('No se pudo conectar con Flask. Verifica que el servidor está encendido.');
    } finally {
      setCargando(false);
    }
  };

  const descargarReporteExcel = async () => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') {
      alert('Excel está disponible desde la web del administrador.');
      return;
    }
    if (!sesion?.access_token) {
      alert('Tu sesión expiró. Inicia sesión nuevamente.');
      return;
    }
    setCargando(true);
    try {
      const respuesta = await fetchAPI(`/reportes/estacionamiento/excel${parametrosReporte()}`, {
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      if (!respuesta.ok) {
        const datos = await respuesta.json().catch(() => ({}));
        alert(datos.error || 'No se pudo descargar el archivo Excel.');
        return;
      }
      const archivo = await respuesta.blob();
      const url = URL.createObjectURL(archivo);
      const enlace = document.createElement('a');
      enlace.href = url;
      enlace.download = `reporte_parqueadero_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(enlace);
      enlace.click();
      document.body.removeChild(enlace);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error('Error al descargar Excel:', error);
      alert('No se pudo conectar con Flask para descargar el Excel.');
    } finally {
      setCargando(false);
    }
  };

  // ---------------- REGISTRAR ENTRADA ----------------

  const registrarEntrada = async () => {
    if (!sesion?.access_token || (!esAdministrador && !sesion?.id_usuario)) {
      alert('Tu sesión no es válida. Inicia sesión nuevamente.');
      return;
    }

    let cuerpo;
    if (esAdministrador) {
      if (!puestoSeleccionado) {
        alert('Selecciona un puesto disponible.');
        return;
      }
      if (tipoEntradaAdmin === 'visitante') {
        if (!nombreVisitante.trim()) { alert('Escribe el nombre del visitante.'); return; }
        cuerpo = { nombre_visitante: nombreVisitante.trim(), id_puesto: Number(puestoSeleccionado.id_puesto) };
      } else {
        if (!usuarioSeleccionado || usuarioSeleccionado.tiene_estacionamiento_activo) {
          alert('Selecciona un empleado que no tenga un puesto activo.'); return;
        }
        cuerpo = { id_usuario: Number(usuarioSeleccionado.id_usuario), id_puesto: Number(puestoSeleccionado.id_puesto ?? puestoSeleccionado.id) };
      }
    } else {
      cuerpo = {};
    }

    setCargando(true);
    let obteniendoUbicacion = false;

    try {
      if (!esAdministrador) {
        obteniendoUbicacion = true;
        const permiso = await Location.requestForegroundPermissionsAsync();
        if (permiso.status !== 'granted') {
          alert('Para registrar tu entrada debes permitir el acceso a la ubicación mientras usas la app.');
          return;
        }
        const posicion = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
        const precision = posicion.coords.accuracy;
        if (precision == null || precision > 50) {
          alert('La ubicación no tiene suficiente precisión (máximo 50 m). Activa el GPS, espera unos segundos y vuelve a intentarlo.');
          return;
        }
        cuerpo = {
          ...cuerpo,
          latitud: posicion.coords.latitude,
          longitud: posicion.coords.longitude,
          precision_metros: precision,
        };
        obteniendoUbicacion = false;
      }

      const respuesta = await fetchAPI(
        '/estacionamiento/entrada',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sesion.access_token}`,
          },
          body: JSON.stringify(cuerpo),
        }
      );

      const datos = await respuesta.json();

      if (respuesta.status === 401) {
        alert('Tu sesión expiró. Inicia sesión nuevamente.');
        cerrarSesion();
        return;
      }

      if (!respuesta.ok) {
        alert(datos.error || 'No se pudo registrar la entrada.');
        return;
      }

      setPuestoSeleccionado(null);
      setUsuarioSeleccionado(null);
      setNombreVisitante('');
      if (!esAdministrador) {
        if (datos.token_seguimiento) await guardarTokenSeguimiento(datos.token_seguimiento);
        setEntradaActivaEmpleado({
          id_registro: datos.id_registro,
          id_usuario: datos.id_usuario,
          id_puesto: datos.id_puesto,
          codigo_puesto: datos.codigo_puesto,
          latitud_entrada: datos.latitud_entrada,
          longitud_entrada: datos.longitud_entrada,
          precision_entrada_metros: datos.precision_entrada_metros,
        });
        muestrasFueraRadio.current = 0;
        alertaSalidaMostrada.current = false;
      }
      alert(`Entrada registrada correctamente en ${datos.codigo_puesto || 'el puesto asignado'}.`);
      await consultarPuestos();
    } catch (error) {
      console.error('Error al registrar entrada:', error);
      alert(obteniendoUbicacion
        ? 'No se pudo obtener tu ubicación. Activa el GPS; en la web abre el sitio desde localhost o una dirección HTTPS y vuelve a intentarlo.'
        : 'No se pudo conectar con el servidor Flask.');
    } finally {
      setCargando(false);
    }
  };

  // ---------------- REGISTRAR SALIDA ----------------

  // Cambia el puesto asociado a una entrada activa, sin registrar salida ni reiniciar su sesión.
  const reubicarEstacionamiento = async () => {
    if (!registroReubicando || !puestoSeleccionado || !sesion?.access_token) {
      alert('Selecciona una entrada activa y un puesto libre.');
      return;
    }
    if (Number(registroReubicando.id_puesto) === Number(puestoSeleccionado.id_puesto ?? puestoSeleccionado.id)) {
      alert('Selecciona un puesto diferente al que ocupa actualmente.');
      return;
    }

    setCargando(true);
    try {
      const respuesta = await fetchAPI('/estacionamiento/reubicar', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sesion.access_token}`,
        },
        body: JSON.stringify({
          id_registro: Number(registroReubicando.id_registro),
          id_puesto_nuevo: Number(puestoSeleccionado.id_puesto ?? puestoSeleccionado.id),
        }),
      });
      const datos = await respuesta.json().catch(() => ({}));
      if (respuesta.status === 401) {
        alert('Tu sesión expiró. Inicia sesión nuevamente.');
        cerrarSesion();
        return;
      }
      if (!respuesta.ok) {
        alert(datos.error || 'No se pudo reubicar el estacionamiento. Actualiza los puestos e intenta de nuevo.');
        return;
      }
      alert(`Reubicación completada. ${registroReubicando.nombre} ahora ocupa ${datos.codigo_puesto}. La hora de entrada y el tiempo de uso se conservaron.`);
      setRegistroReubicando(null);
      setPuestoSeleccionado(null);
      await consultarPuestos();
    } catch (error) {
      console.error('Error al reubicar estacionamiento:', error);
      alert('No se pudo conectar con el servidor Flask.');
    } finally {
      setCargando(false);
    }
  };

  const registrarSalida = async (idUsuarioObjetivo = sesion?.id_usuario, idRegistroObjetivo = null) => {
    const idRegistroActivo = entradaActivaEmpleado?.id_registro;
    if (!sesion?.access_token || (!idUsuarioObjetivo && !idRegistroObjetivo)) {
      alert('Tu sesión no es válida. Inicia sesión nuevamente.');
      cerrarSesion();
      return false;
    }

    const idUsuarioSalida = idUsuarioObjetivo == null ? null : Number(idUsuarioObjetivo);
    const idRegistroSalida = idRegistroObjetivo == null ? null : Number(idRegistroObjetivo);
    const usarRegistroActivo = esAdministrador && Number.isInteger(idRegistroSalida) && idRegistroSalida > 0;
    if (!usarRegistroActivo && (!Number.isInteger(idUsuarioSalida) || idUsuarioSalida <= 0)) {
      alert('No se pudo identificar al empleado. Selecciona nuevamente el registro activo.');
      return false;
    }

    setCargando(true);

    try {
      const respuesta = await fetchAPI(
        '/estacionamiento/salida',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sesion.access_token}`,
          },
          body: JSON.stringify(usarRegistroActivo ? { id_registro: idRegistroSalida } : { id_usuario: idUsuarioSalida }),
        }
      );

      const textoRespuesta = await respuesta.text();
      let datos = {};
      try {
        datos = textoRespuesta ? JSON.parse(textoRespuesta) : {};
      } catch {
        datos = { error: `Flask respondió con HTTP ${respuesta.status}, pero no envió JSON.` };
      }

      if (respuesta.status === 401) {
        alert('La sesión expiró. Inicia sesión nuevamente.');
        cerrarSesion();
        return false;
      }

      if (!respuesta.ok) {
        if (!esAdministrador) {
          alertaSalidaMostrada.current = false;
        }
        alert(datos.error || datos.message || `Flask respondió con HTTP ${respuesta.status}.`);
        return false;
      }

      if (esAdministrador) {
        const persona = activosAdmin.find((item) => item.id_registro === idRegistroObjetivo) || usuarios.find((usuario) => usuario.id_usuario === idUsuarioSalida);
        alert(`Salida registrada para ${persona?.nombre || 'la persona'}; se liberó ${datos.codigo_puesto || 'el puesto'}.`);
        setPuestoSeleccionado(null);
        setUsuarioSeleccionado(null);
        await consultarPuestos();
      } else {
        alert(
          `¡Salida registrada correctamente!\n\n` +
          `Fecha de salida: ${datos.fecha_salida || 'Registrada'}\n` +
          (datos.salida_ajustada_a_primera_alerta
            ? `Hora tomada de la primera alerta. Confirmada por ti: ${datos.fecha_confirmacion_salida || 'ahora'}.\n`
            : '') +
          `Tiempo estacionado: ${datos.duracion || 'Calculado'}`
        );
        if (idRegistroActivo) await cancelarSecuenciaAlertasUsuario(idRegistroActivo).catch(() => {});
        await detenerSeguimientoUbicacion();
        setEntradaActivaEmpleado(null);
        setMostrarConfirmacionSalidaGPS(false);
        muestrasFueraRadio.current = 0;
        alertaSalidaMostrada.current = false;
        setPantalla('inicio');
      }
    } catch (error) {
      console.error('Error al registrar salida:', error);
      if (!esAdministrador) {
        alertaSalidaMostrada.current = false;
      }
      alert(`La solicitud de salida no pudo completarse: ${error?.message || 'revisa la conexión con Flask.'}`);
      return false;
    } finally {
      setCargando(false);
    }
    return true;
  };

  useEffect(() => {
    const esEmpleadoAutenticado = sesion?.rol?.toLowerCase() === 'empleado';
    if (!esEmpleadoAutenticado || !entradaActivaEmpleado?.id_registro) {
      manejarActualizacionGPS = null;
      muestrasFueraRadio.current = 0;
      alertaSalidaMostrada.current = false;
      setMostrarConfirmacionSalidaGPS(false);
      setEstadoSeguimientoGPS('sin-entrada');
      setDistanciaGPSSalida(null);
      setPrecisionGPSSalida(null);
      return undefined;
    }

    let cancelado = false;
    let intervaloPrimerPlano = null;
    const recuperarConfirmacionPendiente = async () => {
      try {
        const guardado = await AsyncStorage.getItem(CLAVE_ESTADO_SALIDA);
        const estado = guardado ? JSON.parse(guardado) : null;
        if (!cancelado && estado
          && Number(estado.idRegistro) === Number(entradaActivaEmpleado.id_registro)
          && estado.confirmacionPendiente) {
          setMostrarConfirmacionSalidaGPS(true);
        }
      } catch (error) {
        console.warn('No se pudo recuperar la confirmación de salida pendiente:', error);
      }
    };
    void recuperarConfirmacionPendiente();
    const suscripcionEstadoApp = AppState.addEventListener('change', (estadoApp) => {
      if (estadoApp === 'active') void recuperarConfirmacionPendiente();
    });
    const actualizarInterfaz = (muestra) => {
      if (cancelado) return;
      if (muestra.estado) setEstadoSeguimientoGPS(muestra.estado);
      if (muestra.distancia != null) setDistanciaGPSSalida(muestra.distancia);
      if (muestra.precision != null) setPrecisionGPSSalida(muestra.precision);
      if (muestra.alerta) {
        alertaSalidaMostrada.current = true;
        setMostrarConfirmacionSalidaGPS(true);
      } else if (muestra.estado === 'dentro-radio') {
        alertaSalidaMostrada.current = false;
        setMostrarConfirmacionSalidaGPS(false);
      }
    };
    manejarActualizacionGPS = actualizarInterfaz;
    manejarRespuestaNotificacionSalida = () => {
      if (!cancelado) {
        alertaSalidaMostrada.current = true;
        setMostrarConfirmacionSalidaGPS(true);
      }
    };
    setEstadoSeguimientoGPS('consultando');
    setDistanciaGPSSalida(null);
    setPrecisionGPSSalida(null);

    const consultarUbicacionPrimerPlano = async () => {
      try {
        const posicion = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.High,
          mayShowUserSettingsDialog: true,
        });
        await procesarUbicacionSalida(
          posicion,
          entradaActivaEmpleado.id_registro,
          entradaActivaEmpleado.id_usuario,
          {
            latitude: entradaActivaEmpleado.latitud_entrada,
            longitude: entradaActivaEmpleado.longitud_entrada,
          }
        );
      } catch (error) {
        if (!cancelado) {
          setEstadoSeguimientoGPS('error');
          console.warn('No se pudo consultar la ubicación para el aviso de salida:', error);
        }
      }
    };

    const iniciarSeguimiento = async () => {
      try {
        await prepararAlertasSalida();
        const permiso = await Location.getForegroundPermissionsAsync();
        if (cancelado) return;
        if (permiso.status !== 'granted') {
          setEstadoSeguimientoGPS('sin-permiso');
          return;
        }

        if (Platform.OS !== 'web') {
          let iniciadoEnSegundoPlano = false;
          try {
            iniciadoEnSegundoPlano = await iniciarSeguimientoEnSegundoPlano(entradaActivaEmpleado);
          } catch (error) {
            console.warn('No se pudo iniciar ubicación en segundo plano; se mantendrá mientras la app esté abierta:', error);
          }
          if (cancelado) return;
          if (iniciadoEnSegundoPlano) {
            setEstadoSeguimientoGPS('segundo-plano-activo');
            return;
          }
          setEstadoSeguimientoGPS('solo-primer-plano');
        }

        await consultarUbicacionPrimerPlano();
        if (!cancelado) intervaloPrimerPlano = setInterval(consultarUbicacionPrimerPlano, 5000);
      } catch (error) {
        if (!cancelado) setEstadoSeguimientoGPS('error');
        console.warn('No se pudo iniciar el seguimiento de salida:', error);
      }
    };

    iniciarSeguimiento();
    return () => {
      cancelado = true;
      if (intervaloPrimerPlano) clearInterval(intervaloPrimerPlano);
      suscripcionEstadoApp.remove();
      if (manejarActualizacionGPS === actualizarInterfaz) manejarActualizacionGPS = null;
      if (manejarRespuestaNotificacionSalida) manejarRespuestaNotificacionSalida = null;
    };
  }, [sesion?.rol, entradaActivaEmpleado?.id_registro]);

  const agregarPuesto = async () => {
    const fila = Number(filaNueva), subsuelo = Number(subsueloNuevo), capacidad = Number(capacidadNueva);
    if (![fila, subsuelo, capacidad].every((n) => Number.isInteger(n) && n > 0)) { alert('Usa números enteros positivos para subsuelo, fila y capacidad.'); return; }
    setCargando(true);
    try {
      const res = await fetchAPI('/puestos', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sesion.access_token}` }, body: JSON.stringify({ subsuelo, fila, capacidad }) });
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'No se pudo agregar el puesto.'); return; }
      alert(`Se agregó ${data.codigo} al subsuelo ${data.subsuelo}, fila ${letraFila(data.fila)}.`);
      await consultarPuestos();
    } catch (error) { console.error(error); alert('No se pudo conectar con Flask.'); }
    finally { setCargando(false); }
  };

  const cambiarEstadoPuesto = async (puesto) => {
    const nuevoEstado = estaInhabilitado(puesto) ? 'disponible' : 'inhabilitado';
    setCargando(true);
    try {
      const respuesta = await fetchAPI(`/puestos/${puesto.id_puesto}/estado`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sesion.access_token}`,
        },
        body: JSON.stringify({ estado: nuevoEstado }),
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) {
        alert(datos.error || 'No se pudo cambiar el estado del puesto.');
        return;
      }
      await consultarPuestos();
    } catch (error) {
      console.error('Error al cambiar el estado del puesto:', error);
      alert('No se pudo conectar con Flask.');
    } finally {
      setCargando(false);
    }
  };

  const eliminarPuestoConfirmado = async (puesto) => {
    setCargando(true);
    try {
      const respuesta = await fetchAPI(`/puestos/${puesto.id_puesto}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sesion.access_token}` },
      });
      const datos = await respuesta.json();
      if (!respuesta.ok) {
        alert(datos.error || 'No se pudo eliminar el puesto.');
        return;
      }
      setPuestoSeleccionado(null);
      alert(`${datos.codigo_anterior} se quitó del mapa. El historial se conservó.`);
      await consultarPuestos();
    } catch (error) {
      console.error('Error al eliminar puesto:', error);
      alert('No se pudo conectar con Flask.');
    } finally {
      setCargando(false);
    }
  };

  const solicitarEliminarPuesto = (puesto) => {
    const mensaje = `Se quitará ${tituloPuesto(puesto)} del mapa y se conservará su historial. ¿Continuar?`;
    if (Platform.OS === 'web') {
      if (window.confirm(mensaje)) eliminarPuestoConfirmado(puesto);
      return;
    }
    Alert.alert('Eliminar puesto', mensaje, [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Eliminar', style: 'destructive', onPress: () => eliminarPuestoConfirmado(puesto) },
    ]);
  };

  // ---------------- PANTALLA DE LOGIN ----------------

  const renderLogin = () => (
    <View style={styles.fondo}>
      <StatusBar barStyle="dark-content" backgroundColor="#F3F5F7" />

      <ScrollView
        contentContainerStyle={[styles.contenido, esMovil && { justifyContent: 'flex-start', paddingVertical: 16 }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <KeyboardAvoidingView
          behavior="padding"
          keyboardVerticalOffset={Platform.OS === 'ios' ? 24 : 0}
          style={[styles.centrado, { flexGrow: 1, justifyContent: 'center' }]}
        >
          <View style={[styles.panel, esMovil && styles.panelMovil]}>
            <View
              style={[
                styles.identidad,
                esMovil && styles.identidadMovil,
                esMovil && tecladoVisible && { display: 'none' },
              ]}
            >
              <View style={[styles.contenedorLogo, esMovil && { maxWidth: 270, marginBottom: 10 }]}>
                <Image
                  source={require('./assets/images/logo-instituto.png')}
                  style={[styles.logo, esMovil && { height: 92 }]}
                  resizeMode="contain"
                />
              </View>

              <View style={[styles.lineaRoja, esMovil && { marginBottom: 17 }]} />

              <View style={[styles.iconoParqueadero, esMovil && { width: 46, height: 46, borderRadius: 23, marginBottom: 9 }]}>
                <Text style={styles.letraP}>P</Text>
              </View>

              <Text style={[styles.titulo, esMovil && { fontSize: 23 }]} >PARQUEADERO</Text>

              <Text style={[styles.descripcion, esMovil && { fontSize: 14, lineHeight: 20, marginTop: 8 }]}>
                {'Sistema de gestión\n'}
                {'de estacionamientos'}
              </Text>

              {!esMovil && (
                <View style={styles.decoracion}>
                  <View style={styles.curvaVerde} />
                  <View style={styles.curvaRoja} />
                </View>
              )}
            </View>

            <View style={[styles.formulario, esMovil && styles.formularioMovil]}>
              <View style={styles.acento} />

              <Text style={styles.bienvenida}>¡Bienvenido!</Text>

              <Text style={styles.instruccion}>
                Ingresa tus credenciales para continuar
              </Text>

              <Text style={styles.etiqueta}>Correo electrónico</Text>

              <TextInput
                style={styles.campo}
                placeholder="nombre@empresa.com"
                placeholderTextColor="#778391"
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                value={correo}
                onChangeText={setCorreo}
                editable={!cargando}
                returnKeyType="next"
              />

              <Text style={styles.etiqueta}>Contraseña</Text>

              <View style={styles.campoPassword}>
                <TextInput
                  style={styles.inputPassword}
                  placeholder="Ingresa tu contraseña"
                  placeholderTextColor="#778391"
                  secureTextEntry={!mostrarPassword}
                  value={password}
                  onChangeText={setPassword}
                  autoCapitalize="none"
                  editable={!cargando}
                  returnKeyType="done"
                  onSubmitEditing={iniciarSesion}
                />

                <TouchableOpacity
                  onPress={() => setMostrarPassword(!mostrarPassword)}
                  style={styles.botonVer}
                >
                  <Text style={styles.textoVer}>
                    {mostrarPassword ? 'Ocultar' : 'Ver'}
                  </Text>
                </TouchableOpacity>
              </View>

              <TouchableOpacity
                style={[
                  styles.boton,
                  cargando && styles.botonDeshabilitado,
                ]}
                activeOpacity={0.85}
                onPress={iniciarSesion}
                disabled={cargando}
              >
                {cargando ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <Text style={styles.textoBoton}>
                    → INICIAR SESIÓN
                  </Text>
                )}
              </TouchableOpacity>

              <View style={styles.pie}>
                <View style={styles.lineaPie} />
                <Text style={styles.textoPie}>
                  Tecnológico Internacional · ITI
                </Text>
                <View style={styles.lineaPie} />
              </View>
            </View>
          </View>
        </KeyboardAvoidingView>
      </ScrollView>
    </View>
  );

  // ---------------- TARJETAS DEL PANEL ----------------

  const renderTarjeta = (titulo, descripcion, icono, accion) => (
    <TouchableOpacity
      key={titulo}
      style={styles.tarjeta}
      activeOpacity={0.8}
      onPress={accion}
      disabled={cargando}
    >
      <View style={styles.iconoTarjeta}>
        <Text style={styles.iconoTarjetaTexto}>{icono}</Text>
      </View>

      <Text style={styles.tituloTarjeta}>{titulo}</Text>
      <Text style={styles.descripcionTarjeta}>{descripcion}</Text>
      <Text style={styles.enlaceTarjeta}>Abrir →</Text>
    </TouchableOpacity>
  );

  // ---------------- PANEL PRINCIPAL ----------------

  const renderInicio = () => (
    <View style={styles.fondo}>
      <StatusBar barStyle="light-content" backgroundColor="#2D4658" />

      <ScrollView contentContainerStyle={styles.contenidoDashboard}>
        <View style={styles.cabecera}>
          <View style={styles.cabeceraTexto}>
            <Text style={styles.marca}>PARQUEADERO · ITI</Text>
            <Text style={styles.tituloDashboard}>
              Hola, {sesion.nombre}
            </Text>
            <Text style={styles.subtituloDashboard}>
              {esAdministrador
                ? 'Panel de administración'
                : 'Panel del empleado'}
            </Text>
          </View>

          <TouchableOpacity
            style={styles.botonCerrar}
            onPress={cerrarSesion}
          >
            <Text style={styles.textoCerrar}>Cerrar sesión</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.cuerpoDashboard}>
          <View style={styles.tarjetaBienvenida}>
            <Text style={styles.etiquetaRol}>
              {esAdministrador ? 'ADMINISTRADOR' : 'EMPLEADO'}
            </Text>

            <Text style={styles.tituloBienvenida}>
              {esAdministrador
                ? 'Gestiona el parqueadero'
                : 'Tu espacio de estacionamiento'}
            </Text>

            <Text style={styles.textoBienvenida}>
              {esAdministrador
                ? 'Consulta los puestos, administra los accesos y revisa la información del estacionamiento.'
                : 'Consulta la disponibilidad de los puestos y accede a las funciones de estacionamiento.'}
            </Text>
          </View>

          {!esAdministrador && entradaActivaEmpleado?.id_registro ? (
            <View style={{ backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, marginBottom: 18 }}>
              <Text style={{ color: '#2D4658', fontWeight: 'bold', fontSize: 16, marginBottom: 5 }}>Seguimiento de salida</Text>
              <Text style={{ color: '#53697B', fontSize: 14 }}>
                Estado: {estadoSeguimientoGPS === 'consultando' ? 'iniciando seguimiento GPS…' : estadoSeguimientoGPS === 'segundo-plano-activo' ? 'seguimiento en segundo plano activo' : estadoSeguimientoGPS === 'fuera-radio' ? 'fuera de 100 m; confirmando' : estadoSeguimientoGPS === 'dentro-radio' ? 'dentro de 100 m' : estadoSeguimientoGPS === 'sin-permiso' ? 'permite ubicación mientras usas la app' : estadoSeguimientoGPS === 'sin-permiso-segundo-plano' ? 'activa ubicación: Permitir todo el tiempo' : estadoSeguimientoGPS === 'sin-permiso-notificaciones' ? 'activa las notificaciones de PARQUEADERO' : estadoSeguimientoGPS === 'tarea-no-disponible' ? 'este build no habilita tareas en segundo plano' : estadoSeguimientoGPS === 'servicio-no-iniciado' ? 'Android no inició el servicio de ubicación' : estadoSeguimientoGPS === 'solo-primer-plano' ? 'no se activó el seguimiento en segundo plano' : estadoSeguimientoGPS === 'sin-lectura' ? 'lectura GPS incompleta' : estadoSeguimientoGPS === 'error' ? 'no se pudo consultar el GPS' : 'esperando ubicación'}
              </Text>
              <Text style={{ color: '#53697B', fontSize: 14 }}>
                Distancia detectada: {distanciaGPSSalida == null ? '—' : `${distanciaGPSSalida} m`} · Precisión: {precisionGPSSalida == null ? '—' : `±${precisionGPSSalida} m`}
              </Text>
            </View>
          ) : null}
          {esAdministrador && alertasSalidaAdmin.length > 0 && (
            <View style={{ backgroundColor: '#FFF7E6', borderWidth: 1, borderColor: '#E8C46A', borderRadius: 12, padding: 14, marginBottom: 16 }}>
              <Text style={styles.nombrePuesto}>Hay {alertasSalidaAdmin.length} alerta(s) de salida por verificar</Text>
              <TouchableOpacity style={[styles.botonActualizar, { marginTop: 9, marginBottom: 0 }]} onPress={consultarPuestos}>
                <Text style={styles.textoActualizar}>Abrir puestos para verificar</Text>
              </TouchableOpacity>
            </View>
          )}
          <Text style={styles.tituloSeccion}>Accesos principales</Text>

          <View style={styles.gridTarjetas}>
            {renderTarjeta(
              'Puestos',
              'Consultar espacios libres, ocupados e inhabilitados.',
              'P',
              consultarPuestos
            )}

            {esAdministrador && renderTarjeta(
              'Usuarios',
              'Crear empleados, revisar sus datos y designar varios administradores.',
              'U',
              consultarUsuariosAdmin
            )}

            {esAdministrador
              ? renderTarjeta(
                'Reportes',
                'Consultar registros de estacionamiento.',
                'I',
                consultarReportes
              )
              : renderTarjeta(
                'Registrar salida',
                'Finaliza tu estacionamiento y libera el puesto.',
                'S',
                () => registrarSalida()
              )}
          </View>

          <Text style={styles.notaDashboard}>
            Sistema de gestión de estacionamientos · ITI
          </Text>
        </View>
      </ScrollView>
    </View>
  );

  // ---------------- GESTIÓN DE USUARIOS ----------------

  const renderUsuariosAdmin = () => {
    const campo = (titulo, valor, cambiar, placeholder, opciones = {}) => (
      <View style={{ flexGrow: 1, flexBasis: 220, minWidth: 190, marginBottom: 8 }}>
        <Text style={[styles.estadoPuesto, { marginBottom: 5 }]}>{titulo}</Text>
        <TextInput
          value={valor}
          onChangeText={cambiar}
          placeholder={placeholder}
          placeholderTextColor="#778391"
          autoCapitalize={opciones.autoCapitalize || 'words'}
          keyboardType={opciones.keyboardType || 'default'}
          secureTextEntry={opciones.secureTextEntry || false}
          style={[styles.campo, { marginBottom: 0, minHeight: 48 }]}
        />
      </View>
    );
    const nombreCompleto = (usuario) => [
      usuario.primer_nombre, usuario.segundo_nombre,
      usuario.primer_apellido, usuario.segundo_apellido,
    ].filter(Boolean).join(' ') || usuario.nombre;
    // Normaliza tildes y mayúsculas para que la búsqueda coincida con texto escrito de distintas formas.
    const normalizarBusqueda = (valor) => String(valor || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase();
    // Busca en nombres, apellidos, correo y placa; también permite pegar una frase completa.
    const terminos = normalizarBusqueda(filtroUsuarios).trim().split(/\s+/).filter(Boolean);
    const usuariosFiltrados = usuariosGestion.filter((usuario) => {
      const datosUsuario = normalizarBusqueda([
        usuario.primer_nombre, usuario.segundo_nombre,
        usuario.primer_apellido, usuario.segundo_apellido,
        usuario.nombre, usuario.correo, usuario.placa,
      ].join(' '));
      return terminos.every((termino) => datosUsuario.includes(termino));
    });

    return (
      <View style={styles.fondo}>
        <StatusBar barStyle="light-content" backgroundColor="#2D4658" />
        <ScrollView contentContainerStyle={styles.contenidoDashboard} keyboardShouldPersistTaps="handled">
          <View style={styles.cabecera}>
            <View style={styles.cabeceraTexto}>
              <Text style={styles.marca}>PARQUEADERO · ITI</Text>
              <Text style={styles.tituloDashboard}>Gestión de usuarios</Text>
              <Text style={styles.subtituloDashboard}>Crear empleados y administrar el acceso</Text>
            </View>
            <TouchableOpacity style={styles.botonCerrar} onPress={() => setPantalla('inicio')}>
              <Text style={styles.textoCerrar}>Volver al panel</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.cuerpoDashboard}>
            <Text style={[styles.textoResumen, { marginBottom: 12 }]}>{usuarioEditando ? `Editar empleado: ${usuarioEditando.nombre}` : 'Datos del nuevo empleado'}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
              {campo('Primer nombre *', primerNombreUsuario, setPrimerNombreUsuario, 'Primer nombre')}
              {campo('Segundo nombre *', segundoNombreUsuario, setSegundoNombreUsuario, 'Segundo nombre')}
              {campo('Primer apellido *', primerApellidoUsuario, setPrimerApellidoUsuario, 'Primer apellido')}
              {campo('Segundo apellido *', segundoApellidoUsuario, setSegundoApellidoUsuario, 'Segundo apellido')}
              {campo('Cargo *', cargoUsuario, setCargoUsuario, 'Docente, coordinador…')}
              {campo('Correo *', correoUsuario, setCorreoUsuario, 'correo@organizacion.com', { autoCapitalize: 'none', keyboardType: 'email-address' })}
              {campo('Teléfono *', telefonoUsuario, setTelefonoUsuario, 'Número de teléfono', { autoCapitalize: 'none', keyboardType: 'phone-pad' })}
              {campo('Placa *', placaUsuario, setPlacaUsuario, 'Placa del vehículo', { autoCapitalize: 'characters' })}
              {campo(usuarioEditando ? 'Nueva contraseña (opcional)' : 'Contraseña inicial *', passwordUsuario, setPasswordUsuario, usuarioEditando ? 'Déjala vacía para conservarla' : 'Contraseña del sistema SGA', { autoCapitalize: 'none', secureTextEntry: true })}
            </View>
            <Text style={[styles.estadoPuesto, { marginTop: 4, marginBottom: 12 }]}>{usuarioEditando ? 'Los datos personales son obligatorios. La contraseña solo cambia si escribes una nueva.' : 'Todos los campos son obligatorios. No se guardará el usuario si falta alguno.'}</Text>
            <TouchableOpacity style={[styles.botonActualizar, { opacity: cargando ? 0.5 : 1 }]} onPress={crearUsuarioAdmin} disabled={cargando}>
              <Text style={styles.textoActualizar}>{cargando ? 'Guardando…' : usuarioEditando ? 'Guardar cambios' : 'Crear usuario empleado'}</Text>
            </TouchableOpacity>
            {usuarioEditando && <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#637487' }]} onPress={() => { setUsuarioEditando(null); setPasswordUsuario(''); }} disabled={cargando}><Text style={styles.textoActualizar}>Cancelar edición</Text></TouchableOpacity>}

            <Text style={[styles.textoResumen, { marginTop: 24, marginBottom: 10 }]}>Cuentas del sistema</Text>
            <TextInput
              value={filtroUsuarios}
              onChangeText={setFiltroUsuarios}
              placeholder="Buscar por nombre, apellido, correo o placa"
              placeholderTextColor="#778391"
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel="Filtrar usuarios por nombre, apellido, correo o placa"
              style={[styles.campo, { minHeight: 48, marginBottom: 8 }]}
            />
            <Text style={[styles.estadoPuesto, { marginBottom: 10 }]}>
              Mostrando {usuariosFiltrados.length} de {usuariosGestion.length} cuentas
            </Text>
            {usuariosGestion.length === 0 ? <Text style={styles.textoVacio}>No hay cuentas para mostrar.</Text>
              : usuariosFiltrados.length === 0 ? <Text style={styles.textoVacio}>No se encontraron usuarios con ese filtro.</Text>
              : usuariosFiltrados.map((usuario) => (
              <View key={usuario.id_usuario} style={[styles.filaPuesto, { marginBottom: 8, flexWrap: 'wrap' }]}>
                <View style={[styles.datosPuesto, { minWidth: 220 }]}>
                  <Text style={styles.nombrePuesto}>{nombreCompleto(usuario)}</Text>
                  <Text style={styles.estadoPuesto}>{usuario.rol === 'administrador' ? 'Administrador' : usuario.cargo || 'Empleado'} · {usuario.activo ? 'Activo' : 'Inactivo'}</Text>
                  <Text style={styles.estadoPuesto}>{usuario.correo}</Text>
                  {usuario.rol === 'empleado' && <Text style={styles.estadoPuesto}>Teléfono: {usuario.telefono || '—'} · Placa: {usuario.placa || '—'}</Text>}
                </View>
                {usuario.rol === 'empleado' && (
                  <TouchableOpacity style={[styles.botonActualizar, { marginBottom: 0 }]} onPress={() => {
                    setUsuarioEditando(usuario);
                    setPrimerNombreUsuario(usuario.primer_nombre || '');
                    setSegundoNombreUsuario(usuario.segundo_nombre || '');
                    setPrimerApellidoUsuario(usuario.primer_apellido || '');
                    setSegundoApellidoUsuario(usuario.segundo_apellido || '');
                    setCargoUsuario(usuario.cargo || '');
                    setCorreoUsuario(usuario.correo || '');
                    setTelefonoUsuario(usuario.telefono || '');
                    setPlacaUsuario(usuario.placa || '');
                    setPasswordUsuario('');
                  }} disabled={cargando}>
                    <Text style={styles.textoActualizar}>Editar</Text>
                  </TouchableOpacity>
                )}
                {usuario.activo && usuario.rol === 'empleado' && (
                  <TouchableOpacity style={[styles.botonActualizar, { marginBottom: 0, backgroundColor: '#477B5D' }]} onPress={() => setUsuarioParaTransferir(usuario)} disabled={cargando}>
                    <Text style={styles.textoActualizar}>Designar administrador</Text>
                  </TouchableOpacity>
                )}
              </View>
            ))}
          </View>
        </ScrollView>
        <Modal transparent animationType="fade" visible={!!usuarioParaTransferir} onRequestClose={() => setUsuarioParaTransferir(null)}>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: 22 }}>
            <View style={{ width: '100%', maxWidth: 430, alignSelf: 'center', backgroundColor: '#FFFFFF', borderRadius: 16, padding: 20 }}>
              <Text style={{ color: '#2D4658', fontSize: 20, fontWeight: 'bold', marginBottom: 10 }}>Designar administrador</Text>
              <Text style={{ color: '#53697B', fontSize: 15, lineHeight: 22, marginBottom: 16 }}>
                {usuarioParaTransferir ? `Se asignará el rol de administrador a ${nombreCompleto(usuarioParaTransferir)}. Las demás cuentas administrativas seguirán activas.` : ''}
              </Text>
              <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#477B5D' }]} onPress={designarAdministrador} disabled={cargando}>
                <Text style={styles.textoActualizar}>{cargando ? 'Guardando…' : 'Confirmar designación'}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#637487', marginBottom: 0 }]} onPress={() => setUsuarioParaTransferir(null)} disabled={cargando}>
                <Text style={styles.textoActualizar}>Cancelar</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>
      </View>
    );
  };

  // ---------------- REPORTES DEL ADMINISTRADOR ----------------

  const renderReportes = () => {
    const entradasActivas = reportes.filter((reporte) => !reporte.fecha_salida).length;
    const visitantes = reportes.filter((reporte) => reporte.tipo === 'Visitante').length;
    const duracionSegundos = (valor) => {
      if (!valor) return 0;
      // Las horas de HH:MM:SS no son días; solo se suma el prefijo cuando dice explícitamente "day(s)".
      const texto = String(valor).trim();
      const coincidencia = texto.match(/^(-)?(?:(\d+)\s+days?,\s*)?(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/i);
      if (!coincidencia) return 0;
      const signo = coincidencia[1] ? -1 : 1;
      const dias = Number(coincidencia[2] || 0);
      const horas = Number(coincidencia[3] || 0);
      const minutos = Number(coincidencia[4] || 0);
      const segundos = Number(coincidencia[5] || 0);
      return signo * (dias * 86400 + horas * 3600 + minutos * 60 + segundos);
    };
    const formatoTiempo = (segundos) => {
      const horas = Math.floor(segundos / 3600);
      const minutos = Math.floor((segundos % 3600) / 60);
      return `${horas} h ${minutos} min`;
    };
    const finalizadas = reportes.filter((r) => r.fecha_salida);
    const promedio = finalizadas.length
      ? finalizadas.reduce((suma, r) => suma + duracionSegundos(r.duracion), 0) / finalizadas.length
      : null;
    const porPuesto = {};
    const porEmpleado = {};
    reportes.forEach((r) => {
      const puesto = porPuesto[r.puesto] || (porPuesto[r.puesto] = { usos: 0, subsuelo: r.subsuelo, empleados: {} });
      puesto.usos += 1;
      if (r.tipo === 'Empleado') {
        const usoEmpleadoPuesto = puesto.empleados[r.nombre] || (puesto.empleados[r.nombre] = { usos: 0, segundos: 0 });
        usoEmpleadoPuesto.usos += 1;
        if (r.fecha_salida) usoEmpleadoPuesto.segundos += duracionSegundos(r.duracion);
        const empleado = porEmpleado[r.nombre] || (porEmpleado[r.nombre] = { usos: 0, segundos: 0, finalizadas: 0 });
        empleado.usos += 1;
        if (r.fecha_salida) {
          empleado.segundos += duracionSegundos(r.duracion);
          empleado.finalizadas += 1;
        }
      }
    });
    const puestosOrdenados = Object.entries(porPuesto).sort((a, b) => b[1].usos - a[1].usos);
    const empleadosOrdenados = Object.entries(porEmpleado).sort((a, b) => b[1].usos - a[1].usos);
    const puestoMasUsado = puestosOrdenados[0];
    const textoPeriodo = fechaDesdeReporte || fechaHastaReporte
      ? `${fechaDesdeReporte || 'Inicio'} a ${fechaHastaReporte || 'Hoy'}`
      : 'Todo el historial';
    const tarjeta = (titulo, valor, detalle) => (
      <View key={titulo} style={{ flexGrow: 1, minWidth: 170, backgroundColor: '#FFFFFF', borderRadius: 12, padding: 16, borderWidth: 1, borderColor: '#E0E5EA' }}>
        <Text style={styles.estadoPuesto}>{titulo}</Text>
        <Text style={{ color: '#2D4658', fontSize: 25, fontWeight: 'bold', marginTop: 6 }}>{valor}</Text>
        {!!detalle && <Text style={[styles.estadoPuesto, { marginTop: 4 }]}>{detalle}</Text>}
      </View>
    );
    const barra = (titulo, metrica, maximo, detalle) => (
      <View key={titulo} style={{ marginBottom: 13 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 10 }}>
          <Text style={styles.nombrePuesto}>{titulo}</Text>
          <Text style={styles.estadoPuesto}>{detalle}</Text>
        </View>
        <View style={{ height: 9, backgroundColor: '#E8EDF1', borderRadius: 6, marginTop: 6 }}>
          <View style={{ height: 9, width: `${Math.max(5, (metrica / Math.max(1, maximo)) * 100)}%`, backgroundColor: '#477B5D', borderRadius: 6 }} />
        </View>
      </View>
    );

    return (
      <View style={styles.fondo}>
        <StatusBar barStyle="light-content" backgroundColor="#2D4658" />
        <ScrollView contentContainerStyle={styles.contenidoDashboard}>
          <View style={styles.cabecera}>
            <View style={styles.cabeceraTexto}>
              <Text style={styles.marca}>PARQUEADERO · ITI</Text>
              <Text style={styles.tituloDashboard}>Dashboard y reportes</Text>
              <Text style={styles.subtituloDashboard}>Uso del parqueadero · {textoPeriodo}</Text>
            </View>
            <TouchableOpacity style={styles.botonCerrar} onPress={() => setPantalla('inicio')}>
              <Text style={styles.textoCerrar}>Volver al panel</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.cuerpoDashboard}>
            <Text style={[styles.textoResumen, { marginBottom: 8 }]}>Filtrar por fechas de entrada</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 12 }}>
              {Platform.OS === 'web' ? React.createElement('input', {
                type: 'date', value: fechaDesdeReporte,
                onChange: (evento) => setFechaDesdeReporte(evento.target.value),
                'aria-label': 'Fecha desde', title: 'Desde: elige en el calendario o escribe la fecha',
                style: { flexGrow: 1, minWidth: 180, minHeight: 48, padding: 12, marginBottom: 0, border: '1px solid #CBD5E1', borderRadius: 8, fontSize: 15, color: '#2D4658', backgroundColor: '#FFFFFF', boxSizing: 'border-box' },
              }) : <View style={{ flexDirection: 'row', alignItems: 'center', flexGrow: 1, minWidth: 180, gap: 6 }}>
                <TextInput value={fechaDesdeReporte} onChangeText={(texto) => cambiarFechaManual('desde', texto)} placeholder="Desde: AAAA-MM-DD" keyboardType="numeric" maxLength={10} style={[styles.campo, { flex: 1, marginBottom: 0 }]} />
                <TouchableOpacity onPress={() => abrirCalendarioFecha('desde')} accessibilityLabel="Abrir calendario para fecha desde" style={{ minHeight: 48, paddingHorizontal: 12, borderRadius: 8, backgroundColor: '#2D4658', justifyContent: 'center' }}><Text style={{ color: '#FFFFFF', fontSize: 19 }}>📅</Text></TouchableOpacity>
              </View>}
              {Platform.OS === 'web' ? React.createElement('input', {
                type: 'date', value: fechaHastaReporte,
                onChange: (evento) => setFechaHastaReporte(evento.target.value),
                'aria-label': 'Fecha hasta', title: 'Hasta: elige en el calendario o escribe la fecha',
                style: { flexGrow: 1, minWidth: 180, minHeight: 48, padding: 12, marginBottom: 0, border: '1px solid #CBD5E1', borderRadius: 8, fontSize: 15, color: '#2D4658', backgroundColor: '#FFFFFF', boxSizing: 'border-box' },
              }) : <View style={{ flexDirection: 'row', alignItems: 'center', flexGrow: 1, minWidth: 180, gap: 6 }}>
                <TextInput value={fechaHastaReporte} onChangeText={(texto) => cambiarFechaManual('hasta', texto)} placeholder="Hasta: AAAA-MM-DD" keyboardType="numeric" maxLength={10} style={[styles.campo, { flex: 1, marginBottom: 0 }]} />
                <TouchableOpacity onPress={() => abrirCalendarioFecha('hasta')} accessibilityLabel="Abrir calendario para fecha hasta" style={{ minHeight: 48, paddingHorizontal: 12, borderRadius: 8, backgroundColor: '#2D4658', justifyContent: 'center' }}><Text style={{ color: '#FFFFFF', fontSize: 19 }}>📅</Text></TouchableOpacity>
              </View>}
              <TouchableOpacity style={styles.botonActualizar} onPress={consultarReportes} disabled={cargando}>
                <Text style={styles.textoActualizar}>{cargando ? 'Cargando...' : 'Aplicar fechas'}</Text>
              </TouchableOpacity>
              {Platform.OS === 'web' && (
                <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#477B5D' }]} onPress={descargarReporteExcel} disabled={cargando}>
                  <Text style={styles.textoActualizar}>{cargando ? 'Preparando...' : 'Descargar Excel (.xlsx)'}</Text>
                </TouchableOpacity>
              )}
            </View>

            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
              {tarjeta('Entradas en el periodo', reportes.length, `${entradasActivas} activas`)}
              {tarjeta('Puesto más utilizado', puestoMasUsado?.[0] || '—', puestoMasUsado ? `${puestoMasUsado[1].usos} entradas` : 'Sin registros')}
              {tarjeta('Tiempo promedio', promedio == null ? '—' : formatoTiempo(promedio), 'Solo visitas con salida registrada')}
              {tarjeta('Visitantes ingresados', visitantes, 'En el periodo seleccionado')}
            </View>

            <View style={{ backgroundColor: '#FFF7E6', borderWidth: 1, borderColor: '#E8C46A', borderRadius: 12, padding: 15, marginBottom: 18 }}>
              <Text style={[styles.textoResumen, { marginBottom: 8 }]}>Alertas de salida para verificar ({alertasSalidaAdmin.length})</Text>
              {alertasSalidaAdmin.length === 0 ? <Text style={styles.estadoPuesto}>No hay alertas pendientes. El panel se actualiza automáticamente cada 30 segundos.</Text> : alertasSalidaAdmin.map((alerta) => (
                <View key={alerta.id_alerta} style={{ paddingVertical: 9, borderTopWidth: 1, borderTopColor: '#E8C46A', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <View style={{ flex: 1, minWidth: 200 }}>
                    <Text style={styles.nombrePuesto}>{alerta.nombre} · {alerta.puesto || 'Puesto'}</Text>
                    <Text style={styles.estadoPuesto}>Sin respuesta desde {new Date(alerta.detectada_en).toLocaleString()}</Text>
                  </View>
                  <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#477B5D', marginBottom: 0 }]} onPress={() => marcarAlertaVerificada(alerta.id_alerta)}>
                    <Text style={styles.textoActualizar}>Marcar verificada</Text>
                  </TouchableOpacity>
                </View>
              ))}
              {Platform.OS === 'web' && typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission !== 'granted' && (
                <TouchableOpacity style={[styles.botonActualizar, { marginTop: 10, marginBottom: 0 }]} onPress={() => window.Notification.requestPermission()}>
                  <Text style={styles.textoActualizar}>Activar avisos del navegador</Text>
                </TouchableOpacity>
              )}
            </View>

            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 18 }}>
              <View style={{ flexGrow: 1, flexBasis: 320, backgroundColor: '#FFFFFF', borderRadius: 12, padding: 16, borderWidth: 1, borderColor: '#E0E5EA' }}>
                <Text style={[styles.textoResumen, { marginBottom: 14 }]}>Uso por puesto</Text>
                {puestosOrdenados.length ? puestosOrdenados.map(([codigo, datos]) => {
                  const principal = Object.entries(datos.empleados).sort((a, b) => b[1].usos - a[1].usos)[0];
                  return barra(`${codigo} · Subsuelo ${datos.subsuelo ?? '—'}`, datos.usos, puestosOrdenados[0][1].usos, `${datos.usos} usos${principal ? ` · ${principal[0]} (${principal[1].usos} usos, ${formatoTiempo(principal[1].segundos)})` : ''}`);
                }) : <Text style={styles.textoVacio}>No hay entradas en el periodo.</Text>}
              </View>
              <View style={{ flexGrow: 1, flexBasis: 320, backgroundColor: '#FFFFFF', borderRadius: 12, padding: 16, borderWidth: 1, borderColor: '#E0E5EA' }}>
                <Text style={[styles.textoResumen, { marginBottom: 14 }]}>Uso por empleado</Text>
                {empleadosOrdenados.length ? empleadosOrdenados.map(([nombre, datos]) => barra(nombre, datos.usos, empleadosOrdenados[0][1].usos, `${datos.usos} usos · ${formatoTiempo(datos.segundos)} total${datos.finalizadas ? ` · promedio ${formatoTiempo(datos.segundos / datos.finalizadas)}` : ''}`)) : <Text style={styles.textoVacio}>No hay entradas de empleados en el periodo.</Text>}
              </View>
            </View>

            <Text style={[styles.textoResumen, { marginTop: 4, marginBottom: 10 }]}>Detalle de entradas</Text>
            {reportes.length === 0 ? (
              <Text style={styles.textoVacio}>No hay registros de estacionamiento para mostrar en este periodo.</Text>
            ) : reportes.map((reporte, indice) => (
              <View key={reporte.id_registro ?? `${reporte.fecha_entrada}-${indice}`} style={[styles.filaPuesto, { flexDirection: 'column', alignItems: 'stretch', marginBottom: 10 }]}>
                <Text style={styles.nombrePuesto}>{reporte.nombre || 'Visitante'}   {reporte.tipo || 'Entrada'}   {reporte.puesto || 'Puesto'}   Subsuelo {reporte.subsuelo ?? ' '}</Text>
                <Text style={styles.estadoPuesto}>Entrada: {new Date(reporte.fecha_entrada).toLocaleString()}</Text>
                <Text style={styles.estadoPuesto}>Salida: {reporte.fecha_salida ? new Date(reporte.fecha_salida).toLocaleString() : 'Activa'}</Text>
              <Text style={styles.estadoPuesto}>Duración: {reporte.duracion || ' '}   Días: {reporte.dias_uso ?? 0}</Text>
              </View>
            ))}
          </View>
        </ScrollView>
        {renderCalendarioFecha()}
      </View>
    );
  };

  const renderConfirmacionSalidaGPS = () => (
    <Modal
      transparent
      animationType="fade"
      visible={mostrarConfirmacionSalidaGPS}
      onRequestClose={() => {
        setMostrarConfirmacionSalidaGPS(false);
        alertaSalidaMostrada.current = true;
      }}
    >
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: 24 }}>
        <View style={{ backgroundColor: '#FFFFFF', borderRadius: 16, padding: 22, maxWidth: 440, width: '100%', alignSelf: 'center' }}>
          <Text style={{ color: '#2D4658', fontSize: 20, fontWeight: 'bold', marginBottom: 10 }}>¿Sigues estacionado o ya saliste?</Text>
          <Text style={{ color: '#53697B', fontSize: 15, lineHeight: 22, marginBottom: 18 }}>
            Tu ubicación aparece a más de 100 m del parqueadero. Confirma tu situación; si no respondes, se te volverá a avisar y finalmente se notificará al administrador.
          </Text>
          <TouchableOpacity
            style={[styles.botonActualizar, { backgroundColor: '#B3133B' }]}
            onPress={async () => {
              setMostrarConfirmacionSalidaGPS(false);
              const ok = await registrarSalida();
              if (!ok) setMostrarConfirmacionSalidaGPS(true);
            }}
          >
            <Text style={styles.textoActualizar}>Ya salí (registrar salida)</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.botonActualizar, { backgroundColor: '#637487', marginBottom: 0 }]}
            onPress={async () => {
              setMostrarConfirmacionSalidaGPS(false);
              const guardada = await confirmarSigoDentro(
                entradaActivaEmpleado?.id_registro,
                entradaActivaEmpleado?.id_usuario
              );
              if (!guardada) {
                alert('No se pudo enviar tu respuesta al servidor. Comprueba la conexión e inténtalo de nuevo.');
                setMostrarConfirmacionSalidaGPS(true);
              }
            }}
          >
            <Text style={styles.textoActualizar}>Sigo estacionado</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );

  // ---------------- PANTALLA DE PUESTOS ----------------

  const renderPuestos = () => {
    const cantidadDisponibles = puestos.filter(estaDisponible).length;
    const cantidadOcupados = puestos.filter(estaOcupado).length;

    return (
      <View style={styles.fondo}>
        <StatusBar barStyle="light-content" backgroundColor="#2D4658" />

        <ScrollView contentContainerStyle={styles.contenidoDashboard}>
          <View style={styles.cabecera}>
            <View style={styles.cabeceraTexto}>
              <Text style={styles.marca}>PARQUEADERO · ITI</Text>
              <Text style={styles.tituloDashboard}>Puestos</Text>
              <Text style={styles.subtituloDashboard}>
                Disponibilidad del estacionamiento
              </Text>
            </View>

            <TouchableOpacity
              style={styles.botonCerrar}
              onPress={() => setPantalla('inicio')}
            >
              <Text style={styles.textoCerrar}>Volver al panel</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.cuerpoDashboard}>
            <View style={styles.resumenPuestos}>
              <View style={styles.resumenItem}>
                <Text style={[styles.numeroResumen, { color: '#477B5D' }]}>
                  {cantidadDisponibles}
                </Text>
                <Text style={styles.textoResumen}>Disponibles</Text>
              </View>

              <View style={styles.resumenItem}>
                <Text style={[styles.numeroResumen, { color: '#B3133B' }]}>
                  {cantidadOcupados}
                </Text>
                <Text style={styles.textoResumen}>Ocupados</Text>
              </View>
            </View>

            {esAdministrador && alertasSalidaAdmin.length > 0 && (
              <View style={{ backgroundColor: '#FFF7E6', borderWidth: 1, borderColor: '#E8C46A', borderRadius: 12, padding: 15, marginBottom: 16 }}>
                <Text style={[styles.textoResumen, { marginBottom: 8 }]}>Salidas pendientes de verificar ({alertasSalidaAdmin.length})</Text>
                {alertasSalidaAdmin.map((alerta) => (
                  <View key={alerta.id_alerta} style={{ paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#E8C46A' }}>
                    <Text style={styles.nombrePuesto}>{alerta.nombre} · {alerta.puesto || 'Puesto sin identificar'}</Text>
                    <Text style={styles.estadoPuesto}>Revisa físicamente este puesto. Alerta desde {new Date(alerta.detectada_en).toLocaleString()}</Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                      <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#477B5D', marginBottom: 0 }]} disabled={cargando} onPress={() => marcarAlertaVerificada(alerta.id_alerta)}>
                        <Text style={styles.textoActualizar}>Sigue estacionado</Text>
                      </TouchableOpacity>
                      <TouchableOpacity style={[styles.botonActualizar, { backgroundColor: '#B3133B', marginBottom: 0 }]} disabled={cargando} onPress={async () => {
                        const salidaRegistrada = await registrarSalida(alerta.id_usuario, alerta.id_registro);
                        if (salidaRegistrada) setAlertasSalidaAdmin((actuales) => actuales.filter((actual) => Number(actual.id_alerta) !== Number(alerta.id_alerta)));
                      }}>
                        <Text style={styles.textoActualizar}>Está vacío: registrar salida y liberar</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}
              </View>
            )}
            <View style={styles.leyenda}>
              <View style={styles.leyendaItem}>
                <View
                  style={[
                    styles.puntoLeyenda,
                    { backgroundColor: '#477B5D' },
                  ]}
                />
                <Text style={styles.textoLeyenda}>Libre</Text>
              </View>

              <View style={styles.leyendaItem}>
                <View
                  style={[
                    styles.puntoLeyenda,
                    { backgroundColor: '#B3133B' },
                  ]}
                />
                <Text style={styles.textoLeyenda}>Ocupado</Text>
              </View>
            </View>

            <TouchableOpacity
              style={styles.botonActualizar}
              onPress={consultarPuestos}
              disabled={cargando}
            >
              <Text style={styles.textoActualizar}>
                {cargando ? 'Consultando...' : '↻ Actualizar puestos'}
              </Text>
            </TouchableOpacity>

            {esAdministrador ? (
              <View style={{ marginTop: 12, marginBottom: 8 }}>
                <Text style={styles.textoResumen}>¿Qué deseas hacer?</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 10 }}>
                  {[
                    ['empleado', 'Empleado'],
                    ['visitante', 'Visitante autorizado'],
                    ['puestos', 'Agregar puestos'],
                  ].map(([modo, etiqueta]) => (
                    <TouchableOpacity
                      key={modo}
                      style={[styles.botonActualizar, {
                        flexGrow: 1,
                        marginBottom: 0,
                        backgroundColor: tipoEntradaAdmin === modo ? '#2D4658' : '#637487',
                      }]}
                      onPress={() => {
                        setTipoEntradaAdmin(modo);
                        setUsuarioSeleccionado(null);
                        setPuestoSeleccionado(null);
                        setRegistroReubicando(null);
                      }}
                    >
                      <Text style={styles.textoActualizar}>{etiqueta}</Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {tipoEntradaAdmin === 'visitante' && (
                  <View>
                    <Text style={styles.textoResumen}>Nombre del visitante autorizado</Text>
                    <TextInput
                      value={nombreVisitante}
                      onChangeText={setNombreVisitante}
                      placeholder="Escribe el nombre completo"
                      style={{ borderWidth: 1, borderColor: '#D7DEE5', borderRadius: 8, padding: 12, marginTop: 6, marginBottom: 12, backgroundColor: '#FFFFFF' }}
                      maxLength={150}
                    />
                    <Text style={styles.estadoPuesto}>Después selecciona un espacio libre y registra su ingreso.</Text>
                  </View>
                )}

                {tipoEntradaAdmin === 'empleado' && (
                  <View>
                    <Text style={styles.textoResumen}>Empleados y puesto asignado</Text>
                    {usuarios.length === 0 ? (
                      <Text style={styles.textoVacio}>No hay empleados activos.</Text>
                    ) : usuarios.map((usuario) => (
                      <TouchableOpacity
                        key={usuario.id_usuario}
                        onPress={() => {
                          setUsuarioSeleccionado(usuario);
                          setPuestoSeleccionado(null);
                        }}
                        style={[
                          styles.filaPuesto,
                          usuario.tiene_estacionamiento_activo && { opacity: 0.75 },
                          usuarioSeleccionado?.id_usuario === usuario.id_usuario && { borderWidth: 2, borderColor: '#2D4658' },
                        ]}
                      >
                        <View style={styles.datosPuesto}>
                          <Text style={styles.nombrePuesto}>{usuario.nombre}</Text>
                          <Text style={styles.estadoPuesto}>{usuario.correo}</Text>
                          <Text style={[styles.estadoPuesto, { color: usuario.tiene_estacionamiento_activo ? '#B3133B' : '#477B5D' }]}>
                            {usuario.tiene_estacionamiento_activo ? `Ocupa ${usuario.codigo_puesto || 'un puesto'}` : 'Sin puesto activo'}
                          </Text>
                        </View>
                        {usuarioSeleccionado?.id_usuario === usuario.id_usuario && <Text style={styles.etiquetaEstado}>SELECCIONADO</Text>}
                      </TouchableOpacity>
                    ))}
                    {usuarioSeleccionado && !usuarioSeleccionado.tiene_estacionamiento_activo && (
                      <Text style={[styles.estadoPuesto, { marginTop: 10 }]}>Elige un espacio libre para asignarlo.</Text>
                    )}
                    {usuarioSeleccionado?.tiene_estacionamiento_activo && (
                      <TouchableOpacity
                        style={[styles.boton, { marginTop: 10, opacity: cargando ? 0.5 : 1 }]}
                        onPress={() => registrarSalida(usuarioSeleccionado.id_usuario, usuarioSeleccionado.id_registro)}
                        disabled={cargando}
                      >
                        <Text style={styles.textoBoton}>Registrar salida y liberar puesto</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}

                {tipoEntradaAdmin === 'puestos' && (
                  <View>
                    <Text style={styles.nombrePuesto}>Crear puestos o marcar mantenimiento</Text>
                    <Text style={[styles.estadoPuesto, { marginTop: 8 }]}>Subsuelo: piso donde estará el puesto (por ejemplo, 1, 2 o 3).</Text>
                    <TextInput value={subsueloNuevo} onChangeText={setSubsueloNuevo} keyboardType="numeric" placeholder="Subsuelo" style={{ borderWidth: 1, borderColor: '#D7DEE5', borderRadius: 8, padding: 12, marginTop: 6, marginBottom: 10, backgroundColor: '#FFFFFF' }} />
                    <Text style={styles.estadoPuesto}>Fila: número de una fila existente para añadir al final, o el siguiente número para crear una fila.</Text>
                    <TextInput value={filaNueva} onChangeText={setFilaNueva} keyboardType="numeric" placeholder="Fila" style={{ borderWidth: 1, borderColor: '#D7DEE5', borderRadius: 8, padding: 12, marginTop: 6, marginBottom: 10, backgroundColor: '#FFFFFF' }} />
                    <Text style={styles.estadoPuesto}>Capacidad: máximo total de puestos que cabrán en esa fila.</Text>
                    <TextInput value={capacidadNueva} onChangeText={setCapacidadNueva} keyboardType="numeric" placeholder="Capacidad total de la fila" style={{ borderWidth: 1, borderColor: '#D7DEE5', borderRadius: 8, padding: 12, marginTop: 6, marginBottom: 10, backgroundColor: '#FFFFFF' }} />
                    <TouchableOpacity style={styles.botonActualizar} onPress={agregarPuesto} disabled={cargando}>
                      <Text style={styles.textoActualizar}>Agregar 1 puesto</Text>
                    </TouchableOpacity>

                    <Text style={[styles.textoResumen, { marginTop: 18 }]}>Inhabilitar o habilitar puestos</Text>
                    {puestos.map((puesto) => (
                      <View key={puesto.id_puesto} style={[styles.filaPuesto, { marginTop: 8 }]}>
                        <View style={styles.datosPuesto}>
                          <Text style={styles.nombrePuesto}>{tituloPuesto(puesto)}</Text>
                  <Text style={styles.estadoPuesto}>Subsuelo {puesto.subsuelo}, fila {letraFila(puesto.fila)} · {etiquetaEstado(puesto)}</Text>
                        </View>
                        {estaDisponible(puesto) || estaInhabilitado(puesto) ? (
                          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                            <TouchableOpacity
                              style={[styles.botonActualizar, { marginBottom: 0, backgroundColor: estaInhabilitado(puesto) ? '#477B5D' : '#637487' }]}
                              disabled={cargando}
                              onPress={() => cambiarEstadoPuesto(puesto)}
                            >
                              <Text style={styles.textoActualizar}>{estaInhabilitado(puesto) ? 'Habilitar' : 'Inhabilitar'}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={[styles.botonActualizar, { marginBottom: 0, backgroundColor: '#B3133B' }]}
                              disabled={cargando}
                              onPress={() => solicitarEliminarPuesto(puesto)}
                            >
                              <Text style={styles.textoActualizar}>Eliminar</Text>
                            </TouchableOpacity>
                          </View>
                        ) : (
                          <Text style={[styles.estadoPuesto, { color: '#B3133B' }]}>En uso; libéralo primero</Text>
                        )}
                      </View>
                    ))}
                  </View>
                )}
              </View>
            ) : (
              <View style={{ marginTop: 12, marginBottom: 8 }}>
                <Text style={styles.textoResumen}>
                  El sistema asignará automáticamente el primer puesto disponible,
                  priorizando los subsuelos 1, 2 y 3.
                </Text>
                <TouchableOpacity
                  style={[styles.botonActualizar, { marginTop: 10, opacity: !cargando ? 1 : 0.5 }]}
                  onPress={registrarEntrada}
                  disabled={cargando}
                >
                  <Text style={styles.textoActualizar}>Registrar entrada</Text>
                </TouchableOpacity>
              </View>
            )}

            {esAdministrador && tipoEntradaAdmin === 'puestos' ? null : cargando ? (
              <ActivityIndicator
                size="large"
                color="#B3133B"
                style={{ marginTop: 24 }}
              />
            ) : puestos.length === 0 ? (
              <Text style={styles.textoVacio}>No hay puestos para mostrar.</Text>
            ) : (
              [...new Set(puestos.map((p) => p.subsuelo ?? 1))].sort((a, b) => a - b).map((piso) => (
                <View key={`piso-${piso}`} style={{ marginTop: 20 }}>
                  <Text style={styles.nombrePuesto}>Subsuelo {piso}</Text>
                  {[...new Set(puestos.filter((p) => (p.subsuelo ?? 1) === piso).map((p) => p.fila ?? 1))].sort((a, b) => a - b).map((fila) => (
                    <View key={`fila-${piso}-${fila}`} style={{ marginTop: 10 }}>
                       <Text style={styles.estadoPuesto}>Fila {letraFila(fila)}</Text>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
                        {puestos.filter((p) => (p.subsuelo ?? 1) === piso && (p.fila ?? 1) === fila).map((puesto, indice) => {
                          const color = colorEstado(puesto);
                          const seleccionado = puestoSeleccionado === puesto;
                          return (
                            <TouchableOpacity
                              key={puesto.id_puesto ?? puesto.id ?? puesto.codigo ?? indice}
                              activeOpacity={0.75}
                              onPress={() => {
                                if (esAdministrador && estaDisponible(puesto)) setPuestoSeleccionado(puesto);
                                else setPuestoSeleccionado(null);
                              }}
                              style={[styles.puestoRectangulo, { backgroundColor: color }, seleccionado && { borderWidth: 2, borderColor: '#2D4658' }]}
                            >
                              <View style={{ alignItems: 'center' }}>
                                <Text style={[styles.nombrePuesto, { color: '#FFFFFF' }]}>{tituloPuesto(puesto)}</Text>
                                <Text style={{ color: '#FFFFFF', fontSize: 10, marginTop: 4 }}>{etiquetaEstado(puesto)}</Text>
                              </View>
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    </View>
                  ))}
                </View>
              ))
            )}
            {esAdministrador && tipoEntradaAdmin !== 'puestos' && !cargando && (
              <View style={{ marginTop: 12, marginBottom: 16 }}>
                {registroReubicando && (
                  <View style={[styles.filaPuesto, { marginBottom: 12, borderWidth: 1, borderColor: '#D7DEE5' }]}>
                    <View style={styles.datosPuesto}>
                      <Text style={styles.nombrePuesto}>Reubicar a {registroReubicando.nombre}</Text>
                      <Text style={styles.estadoPuesto}>Puesto actual: {registroReubicando.codigo_puesto}. Primero mueve físicamente el vehículo y luego selecciona un espacio libre.</Text>
                      <Text style={styles.estadoPuesto}>La entrada seguirá activa y conservará su hora de inicio.</Text>
                    </View>
                    <TouchableOpacity style={[styles.botonActualizar, { marginBottom: 0 }]} onPress={() => { setRegistroReubicando(null); setPuestoSeleccionado(null); }}>
                      <Text style={styles.textoActualizar}>Cancelar</Text>
                    </TouchableOpacity>
                  </View>
                )}
                {puestoSeleccionado && (
                  <Text style={[styles.textoResumen, { marginBottom: 10 }]}>
                 Puesto seleccionado: {tituloPuesto(puestoSeleccionado)} · subsuelo {puestoSeleccionado.subsuelo}, fila {letraFila(puestoSeleccionado.fila)}
                  </Text>
                )}
                {registroReubicando ? (
                  <TouchableOpacity style={[styles.botonActualizar, { opacity: puestoSeleccionado ? 1 : 0.5 }]} onPress={reubicarEstacionamiento} disabled={!puestoSeleccionado}>
                    <Text style={styles.textoActualizar}>Confirmar reubicación</Text>
                  </TouchableOpacity>
                ) : tipoEntradaAdmin === 'visitante' ? (
                  <TouchableOpacity style={[styles.botonActualizar, { opacity: puestoSeleccionado && nombreVisitante.trim() ? 1 : 0.5 }]} onPress={registrarEntrada} disabled={!puestoSeleccionado || !nombreVisitante.trim()}>
                    <Text style={styles.textoActualizar}>Registrar ingreso autorizado</Text>
                  </TouchableOpacity>
                ) : usuarioSeleccionado && !usuarioSeleccionado.tiene_estacionamiento_activo ? (
                  <TouchableOpacity style={[styles.botonActualizar, { opacity: puestoSeleccionado ? 1 : 0.5 }]} onPress={registrarEntrada} disabled={!puestoSeleccionado}>
                    <Text style={styles.textoActualizar}>Registrar entrada del empleado</Text>
                  </TouchableOpacity>
                ) : null}

                <><Text style={[styles.textoResumen, { marginTop: 18 }]}>Entradas activas</Text>
                  {activosAdmin.length === 0 ? <Text style={styles.textoVacio}>No hay entradas activas.</Text> : activosAdmin.map((activo) => (
                    <View key={activo.id_registro} style={[styles.filaPuesto, { marginTop: 8 }]}>
                      <View style={styles.datosPuesto}>
                        <Text style={styles.nombrePuesto}>{activo.nombre} · {activo.tipo}</Text>
                         <Text style={styles.estadoPuesto}>{activo.codigo_puesto} · Subsuelo {activo.subsuelo}, fila {letraFila(activo.fila)}</Text>
                      </View>
                      <TouchableOpacity
                        style={[styles.botonActualizar, { marginBottom: 0, marginRight: 6 }]}
                        disabled={cargando}
                        onPress={() => {
                          setRegistroReubicando(activo);
                          setPuestoSeleccionado(null);
                          setUsuarioSeleccionado(null);
                        }}
                      >
                        <Text style={styles.textoActualizar}>Reubicar</Text>
                      </TouchableOpacity>
                      <TouchableOpacity style={[styles.botonActualizar, { marginBottom: 0 }]} disabled={cargando} onPress={() => registrarSalida(activo.id_usuario, activo.id_registro)}>
                        <Text style={styles.textoActualizar}>Liberar</Text>
                      </TouchableOpacity>
                    </View>
                  ))}</>}

              </View>
            )}
          </View>
        </ScrollView>
      </View>
    );
  };

  // ---------------- MOSTRAR PANTALLA ACTUAL ----------------

  if (!sesion) {
    return renderLogin();
  }

  if (pantalla === 'puestos') {
    return <>{renderPuestos()}{renderConfirmacionSalidaGPS()}</>;
  }

  if (pantalla === 'reportes') {
    return <>{renderReportes()}{renderConfirmacionSalidaGPS()}</>;
  }

  if (pantalla === 'usuarios') {
    return renderUsuariosAdmin();
  }

  return <>{renderInicio()}{renderConfirmacionSalidaGPS()}</>;
}
