// =====================================================================
// sac-core.js — Núcleo compartido por index.html (panel) y portal.html
//
// Concentra el código que hasta ahora estaba duplicado en las dos
// páginas. Se carga con <script src="sac-core.js"> DESPUÉS de
// supabase-js y xlsx-js-style, y ANTES del <script> propio de cada
// página.
//
// Paso 1 de la unificación: extracción sin cambios de comportamiento.
// El código se mueve tal cual desde index.html, salvo dos ajustes
// imprescindibles para que sirva en ambas páginas:
//   · setAssign() y resolveDebt() llamaban a renderAll(), que solo
//     existe en index.html → ahora llaman al hook onDataChanged(), que
//     cada página asigna (index.html: onDataChanged = renderAll).
//   · showSaving() usaba #savingIndicator sin comprobar que exista; ese
//     elemento no está en portal.html → guarda de nulo.
// =====================================================================

// Hook de repintado: cada página lo sustituye por su propia función.
let onDataChanged = () => {};

// Security: HTML escape function to prevent XSS
function esc(s){if(s===null||s===undefined)return '';const d=document.createElement('div');d.textContent=String(s);return d.innerHTML}

// ===================== SUPABASE =====================
const SUPABASE_URL = 'https://slmoftaapllhshmbtwpb.supabase.co';
const SUPABASE_KEY = 'sb_publishable_oJ3mptvnxvmri14xu2cbow__05Gdy5r';
// persistSession guarda la sesion en localStorage: recargar ya no desloguea.
// autoRefreshToken renueva el access token (1 h) mientras el refresh valga.
// detectSessionInUrl solo hace falta con OAuth; con usuario y contrasena, no.
const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
});

let currentUser = null; // {username, display_name, role, employee_id}

// ===================== AUTENTICACION =====================
//
// Supabase Auth con usuario y contrasena. El usuario que teclea la persona
// se traduce a un email sintetico: silvia -> silvia@sac.retabet.local. Son
// buzones que no existen; Auth solo necesita una cadena con forma de email
// y unica, y los usuarios se crearon con email_confirm.
//
// Antes se usaba do_login, que comprobaba la contrasena pero NO emitia JWT:
// para PostgREST toda peticion seguia siendo anon, y por eso las politicas
// tenian que estar abiertas. Ahora cada peticion va firmada y la RLS puede
// distinguir quien la hace.
const DOMINIO_AUTH = 'sac.retabet.local';

// Perfil de la sesion actual, de la RPC mi_perfil(). Es la unica fuente de
// rol y de employee_id: do_login NO devolvia employee_id, y por eso el
// portal acababa adivinandolo por el nombre de usuario o enseñando un
// selector con toda la plantilla.
let perfil = null;   // {username, display_name, rol, employee_id}

function emailDeUsuario(u){ return String(u || '').trim().toLowerCase() + '@' + DOMINIO_AUTH }
function esAdmin(){ return !!perfil && perfil.rol === 'admin' }

// Lee el perfil del usuario autenticado. Devuelve null si no hay sesion o si
// el usuario no tiene ficha activa en app_users: estar autenticado en
// Supabase no basta para usar la herramienta.
async function cargarPerfil(){
  const { data, error } = await db.rpc('mi_perfil');
  if (error) { console.error('mi_perfil:', error.message); perfil = null; currentUser = null; return null }
  perfil = (data && data[0]) || null;
  currentUser = perfil ? {
    username: perfil.username, display_name: perfil.display_name,
    role: perfil.rol, employee_id: perfil.employee_id,
  } : null;
  return perfil;
}

// Entrada. Devuelve {ok:true, perfil} o {ok:false, motivo}.
async function entrar(usuario, password){
  if (!usuario || !password) return { ok: false, motivo: 'Introduce usuario y contraseña' };
  const { error } = await db.auth.signInWithPassword({ email: emailDeUsuario(usuario), password });
  if (error) {
    console.error('signInWithPassword:', error.message);
    return { ok: false, motivo: 'Usuario o contraseña incorrectos' };
  }
  const p = await cargarPerfil();
  if (!p) {
    // Cuenta en Auth sin ficha activa en app_users: no debe quedarse dentro.
    await db.auth.signOut();
    return { ok: false, motivo: 'Tu usuario no está activo en la herramienta' };
  }
  marcarActividad();
  return { ok: true, perfil: p };
}

// ¿Hay sesion guardada de una visita anterior? Se llama al arrancar la
// pagina, antes de pintar nada.
async function sesionGuardada(){
  const { data } = await db.auth.getSession();
  if (!data || !data.session) return null;
  if (inactivaDemasiado()) { await salir(); return null }
  return cargarPerfil();
}

// Salida. Cierra en Supabase y deja el estado en memoria como recien
// cargada la pagina: si no, los datos de quien salio siguen ahi.
async function salir(){
  pararVigilanciaInactividad();
  try { await db.auth.signOut() } catch (e) { console.error('signOut:', e) }
  perfil = null; currentUser = null; employees = [];
  state.assignments = {}; state.absences = []; state.swapRequests = [];
  state.dayDebts = []; state.taskAssigns = {}; state.nominaEntries = [];
  state.changelog = []; state.dismissedAlerts = new Set(); state.dismissedDebts = new Set();
  HOLIDAYS = {}; AVAIL = {}; HARD_ABS = []; PRE_ASSIGN = {}; FIXED_SCHEDULES = {};
  invalidateStats();
  try { localStorage.removeItem(CLAVE_ACTIVIDAD) } catch (e) {}
}

// ---------- Cierre por inactividad ----------
//
// El plan gratuito de Supabase no tiene caducidad de sesion por inactividad,
// asi que se hace aqui: 8 h sin tocar la pagina y se cierra sesion. La marca
// va en localStorage para que sobreviva a recargas y la compartan las dos
// paginas, que estan en el mismo origen.
const MS_INACTIVIDAD = 8 * 60 * 60 * 1000;
const CLAVE_ACTIVIDAD = 'sac-ultima-actividad';
let _tempInactividad = null, _ultimaEscritura = 0;

function marcarActividad(){
  const ahora = Date.now();
  // No se escribe en cada mousemove: basta con una vez por minuto.
  if (ahora - _ultimaEscritura < 60000) return;
  _ultimaEscritura = ahora;
  try { localStorage.setItem(CLAVE_ACTIVIDAD, String(ahora)) } catch (e) {}
}
function inactivaDemasiado(){
  let ultima = 0;
  try { ultima = Number(localStorage.getItem(CLAVE_ACTIVIDAD)) || 0 } catch (e) {}
  if (!ultima) return false;   // sin marca previa no se echa a nadie
  return (Date.now() - ultima) > MS_INACTIVIDAD;
}
function vigilarInactividad(alCerrar){
  marcarActividad();
  for (const ev of ['click', 'keydown', 'mousemove', 'touchstart', 'focus'])
    window.addEventListener(ev, marcarActividad, { passive: true, capture: true });
  pararVigilanciaInactividad();
  _tempInactividad = setInterval(() => {
    if (inactivaDemasiado()) { pararVigilanciaInactividad(); alCerrar() }
  }, 60000);
}
function pararVigilanciaInactividad(){
  if (_tempInactividad) { clearInterval(_tempInactividad); _tempInactividad = null }
}

// ===================== DATA MODEL =====================
const SHIFTS={morning:{id:'morning',name:'Mañana',time:'08:00-16:00',start:8,end:16,color:'#4FC3F7',abbr:'M'},mid:{id:'mid',name:'Medio',time:'12:00-20:00',start:12,end:20,color:'#81C784',abbr:'Me'},afternoon:{id:'afternoon',name:'Tarde',time:'15:00-23:00',start:15,end:23,color:'#FFB74D',abbr:'T'},closing:{id:'closing',name:'Cierre',time:'16:00-24:00',start:16,end:24,color:'#BA68C8',abbr:'C'},afternoon_14_22:{id:'afternoon_14_22',name:'Tarde 14-22',time:'14:00-22:00',start:14,end:22,color:'#FFB74D',abbr:'T*'},jesus_fri:{id:'jesus_fri',name:'Viernes',time:'15:00-00:00',start:15,end:24,color:'#BA68C8',abbr:'VJ'},jesus_sat:{id:'jesus_sat',name:'Sábado',time:'12:00-20:00',start:12,end:20,color:'#81C784',abbr:'SJ'},jesus_sun:{id:'jesus_sun',name:'Domingo',time:'15:00-00:00',start:15,end:24,color:'#BA68C8',abbr:'DJ'},c_07301545:{id:'c_07301545',name:'07:30-15:45',time:'07:30-15:45',start:7.5,end:15.75,color:'#4FC3F7',abbr:'M*',hidden:true},c_08151600:{id:'c_08151600',name:'08:15-16:00',time:'08:15-16:00',start:8.25,end:16.0,color:'#4FC3F7',abbr:'M*',hidden:true},c_08301430:{id:'c_08301430',name:'08:30-14:30',time:'08:30-14:30',start:8.5,end:14.5,color:'#4FC3F7',abbr:'M*',hidden:true},c_08301600:{id:'c_08301600',name:'08:30-16:00',time:'08:30-16:00',start:8.5,end:16.0,color:'#4FC3F7',abbr:'M*',hidden:true},c_08301630:{id:'c_08301630',name:'08:30-16:30',time:'08:30-16:30',start:8.5,end:16.5,color:'#4FC3F7',abbr:'M*',hidden:true},c_09301630:{id:'c_09301630',name:'09:30-16:30',time:'09:30-16:30',start:9.5,end:16.5,color:'#4FC3F7',abbr:'M*',hidden:true},c_10301830:{id:'c_10301830',name:'10:30-18:30',time:'10:30-18:30',start:10.5,end:18.5,color:'#4FC3F7',abbr:'M*',hidden:true},c_11001900:{id:'c_11001900',name:'11:00-19:00',time:'11:00-19:00',start:11.0,end:19.0,color:'#4FC3F7',abbr:'M*',hidden:true},c_11002300:{id:'c_11002300',name:'11:00-23:00',time:'11:00-23:00',start:11.0,end:23.0,color:'#4FC3F7',abbr:'M*',hidden:true},c_12001830:{id:'c_12001830',name:'12:00-18:30',time:'12:00-18:30',start:12.0,end:18.5,color:'#FFB74D',abbr:'T*',hidden:true},c_12002100:{id:'c_12002100',name:'12:00-21:00',time:'12:00-21:00',start:12.0,end:21.0,color:'#FFB74D',abbr:'T*',hidden:true},c_15000000:{id:'c_15000000',name:'15:00-00:00',time:'15:00-00:00',start:15.0,end:24.0,color:'#FFB74D',abbr:'T*',hidden:true},c_15002345:{id:'c_15002345',name:'15:00-23:45',time:'15:00-23:45',start:15.0,end:23.75,color:'#FFB74D',abbr:'T*',hidden:true},c_15302300:{id:'c_15302300',name:'15:30-23:00',time:'15:30-23:00',start:15.5,end:23.0,color:'#FFB74D',abbr:'T*',hidden:true},c_15302315:{id:'c_15302315',name:'15:30-23:15',time:'15:30-23:15',start:15.5,end:23.25,color:'#FFB74D',abbr:'T*',hidden:true},c_16002345:{id:'c_16002345',name:'16:00-23:45',time:'16:00-23:45',start:16.0,end:23.75,color:'#FFB74D',abbr:'T*',hidden:true},c_16302300:{id:'c_16302300',name:'16:30-23:00',time:'16:30-23:00',start:16.5,end:23.0,color:'#FFB74D',abbr:'T*',hidden:true}};
const ABSENCES={sick:{id:'sick',name:'Baja médica',color:'#E57373'},vacation:{id:'vacation',name:'Vacaciones',color:'#FFF176'},permission:{id:'permission',name:'Permiso',color:'#F48FB1'},paternity:{id:'paternity',name:'Paternidad',color:'#90CAF9'},swap:{id:'swap',name:'Cambio solicitado',color:'#4DD0E1'}};
const COVERAGE_MIN={morning:3,tarde:3,mid:0};

// Festivos (cargados desde DB)
let HOLIDAYS={};
function isHoliday(d){return HOLIDAYS[fmtDate(d)]||null}
// Horas anuales máximas por año natural (INT-01, 15/12/2026).
// 2026: 1.698 h. 2027: 1.694 h, confirmado por Mikel. Cada año nuevo hay que añadirlo aquí;
// un año sin entrada usa el último año conocido.
const ANNUAL_HOURS_BY_YEAR={2026:1698,2027:1694};
function horasAnuales(y){if(ANNUAL_HOURS_BY_YEAR[y]!=null)return ANNUAL_HOURS_BY_YEAR[y];const ks=Object.keys(ANNUAL_HOURS_BY_YEAR).map(Number).sort((a,b)=>a-b);return ANNUAL_HOURS_BY_YEAR[ks.at(-1)]}
// Valor del año en curso, solo para quien no tiene un año de contexto.
const ANNUAL_HOURS=horasAnuales(new Date().getFullYear());
// Máximo de días de trabajo seguidos: el siguiente queda bloqueado (confirmado por Mikel, 15/12/2026).
const MAX_DIAS_SEGUIDOS=5;
// Año que se está consultando: el de la semana visible. Sin semana, el año en curso.
function anioVista(){return (typeof state!=='undefined'&&state.currentWeekStart?state.currentWeekStart:new Date()).getFullYear()}
const ANNUAL_VACATION=22;
const DAYS=['Lunes','Martes','Miércoles','Jueves','Viernes','Sábado','Domingo'];

function getShiftHours(type){if(!SHIFTS[type])return 0;return SHIFTS[type].end-SHIFTS[type].start}

let employees = []; // Cargados desde DB

// ROTATION: ciclo de 4 semanas por empleado. HOY NO SE USA.
//
// A 2026-09-10, sac_config.ROTATION solo contiene dos claves, borja y eider,
// y ambas valen null. Como getAssign hace `if(ROTATION[eid])`, esa rama es
// inalcanzable para todo el mundo: los cuadrantes salen enteros de la tabla
// assignments (3.063 filas), y lo que no tenga fila sale como "free".
//
// Se conserva a proposito, no es codigo muerto olvidado:
//   · el planificador anual de index.html (renderPlanStep4, generatePlan,
//     editPlanRotation, exportPlanExcel) se apoya entero en ella. Con
//     ROTATION vacia genera un ano vacio, que es lo que hace hoy.
//   · cycleWeek() y la etiqueta "Semana N del ciclo" del cuadrante siguen
//     calculando sobre la fecha de referencia 2025-01-06, asi que muestran
//     un numero de ciclo que ahora mismo no significa nada.
//
// Quitarlo es una decision de producto (¿se retoma la rotacion por ciclos o
// los cuadrantes son siempre manuales?), no una limpieza. Ver DIAGNOSTICO.md.
let ROTATION={}

let state={assignments:{},absences:[],swapRequests:[],changelog:[],dayDebts:[],dismissedAlerts:new Set(),dismissedDebts:new Set(),taskAssigns:{},nominaEntries:[],currentWeekStart:getMonday(new Date()),closedDays:['12-25','01-01']};

// ===================== DATE UTILS =====================
function getMonday(d){d=new Date(d);const day=d.getDay();d.setDate(d.getDate()-day+(day===0?-6:1));return d}
function addDays(d,n){const r=new Date(d);r.setDate(r.getDate()+n);return r}
// OJO: en hora LOCAL, no UTC. toISOString() convertía a UTC y, como España va
// siempre por delante (+1 o +2), toda fecha construida a medianoche local caía
// al día anterior. Afectaba a dos sitios:
//   · fmtDate(new Date()) entre las 00:00 y las 02:00 -> el portal enseñaba el
//     día anterior a quien lo miraba al salir del turno de cierre.
//   · _parseD() de index.html, que construye medianoche local: el flujo de baja
//     mostraba un día y escribía en el anterior.
// Las fechas construidas a las 12:00 (la mayoría) daban lo mismo de las dos
// formas, así que el resto del cuadrante no se ve afectado.
function fmtDate(d){const p=n=>String(n).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())}
function fmtShort(d){return d.getDate()+'/'+(d.getMonth()+1)}
function weekDates(m){return Array.from({length:7},(_,i)=>addDays(m,i))}
// Semana del ciclo de 4 semanas. Solo la usan ROTATION (inactiva, ver arriba)
// y la etiqueta del cuadrante, que por tanto ensena un numero sin uso real.
function cycleWeek(d){const ref=new Date(2025,0,6);return(((Math.floor((d-ref)/864e5/7)%4)+4)%4)}
function isClosed(d){const mm=String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');return state.closedDays.includes(mm)}

// ===================== WORK PATTERN HELPERS =====================
function isWorkDay(d,eid){const a=getAssign(d,eid);return a.type&&SHIFTS[a.type]}
function getWeekFreeDays(d,eid){const m=getMonday(d);let f=0;for(let i=0;i<7;i++)if(!isWorkDay(addDays(m,i),eid))f++;return f}
function getConsecutiveIfAssigned(d,eid){let c=1,b=1;while(b<14){if(isWorkDay(addDays(d,-b),eid)){c++;b++}else break}let f=1;while(f<14){if(isWorkDay(addDays(d,f),eid)){c++;f++}else break}return c}
function getConsecutiveWorkDays(d,eid){if(!isWorkDay(d,eid))return 0;let c=1,b=1;while(b<14){if(isWorkDay(addDays(d,-b),eid)){c++;b++}else break}let f=1;while(f<14){if(isWorkDay(addDays(d,f),eid)){c++;f++}else break}return c}
function getActiveDebts(eid){return state.dayDebts.filter(d=>d.employee_id===eid&&!d.resolved)}
function getSwapCountThisYear(eid){const y=String(new Date().getFullYear());return state.swapRequests.filter(s=>s.requester_id===eid&&s.created_at&&s.created_at.startsWith(y)).length}

// Caché de estadísticas anuales.
//
// Recalcular un año es 365 getAssign por empleado, y una sola pasada de render
// llama a getAnnualStats una vez por empleado en el cuadrante y otra en la ficha
// de Empleados, así que sin caché se recalcula lo mismo varias veces seguidas.
//
// La caché dura SOLO la tarea en curso: en cuanto termina la ejecución síncrona
// que la llenó, se tira. Una pasada de render la aprovecha entera y ningún
// render posterior puede leer datos viejos.
//
// Antes la clave era la semana visible, así que tras cambiar un turno las horas
// y las vacaciones seguían mostrando el valor anterior hasta cambiar de semana.
// Invalidarla a mano en cada sitio que toca state.assignments no era viable: hay
// más de veinte y cualquiera nuevo se olvidaría. Atarla a la tarea no se olvida.
let _annualCache={},_annualCacheProgramada=false;
function invalidateStats(){_annualCache={}}
function getAnnualStats(eid,anio){
  // Sin año explícito se usa el año en curso. La caché se guarda por año y empleado.
  const year=anio||new Date().getFullYear();
  const ck=year+'|'+eid;
  if(!_annualCacheProgramada){
    _annualCacheProgramada=true;
    queueMicrotask(()=>{_annualCache={};_annualCacheProgramada=false});
  }
  if(_annualCache[ck])return _annualCache[ck];
  
  let totalHours=0,workDays=0,vacDays=0,sickDays=0,patDays=0,permDays=0;
  let d=new Date(year+'-01-01T12:00:00');
  const end=new Date(year+'-12-31T12:00:00');
  
  while(d<=end){
    if(!isClosed(d)){
      const a=getAssign(d,eid);
      if(a.type&&SHIFTS[a.type]){
        totalHours+=getShiftHours(a.type);
        workDays++;
      } else if(a.type==='vacation'){
        vacDays++;
      } else if(a.type==='sick'){
        sickDays++;
      } else if(a.type==='paternity'){
        patDays++;
      } else if(a.type==='permission'){
        permDays++;
      }
    }
    d=addDays(d,1);
  }
  
  const target=horasAnuales(year);
  const hoursRemaining=target-totalHours;
  const vacRemaining=ANNUAL_VACATION-vacDays;
  const hoursPct=Math.min(Math.round(totalHours/target*100),100);
  const vacPct=Math.min(Math.round(vacDays/ANNUAL_VACATION*100),100);
  
  const result={year,target,totalHours,workDays,vacDays,sickDays,patDays,permDays,hoursRemaining,vacRemaining,hoursPct,vacPct};
  _annualCache[ck]=result;
  return result;
}
function getPendingSwaps(){return state.swapRequests.filter(s=>s.status==='pending')}

// ===================== ASSIGNMENTS =====================
// Employee availability windows (null = no limit)
let AVAIL={}
let HARD_ABS=[]; // Cargados desde DB


function aKey(d,eid){return fmtDate(d)+'_'+eid}
// Pre-computed coverage fixes (VALIDATED: 0 Jesus weekday violations, 58 entries)
let PRE_ASSIGN={}; // Cargados desde DB


// Fixed date-based schedules for temporary employees (no rotation cycle)
let FIXED_SCHEDULES={}; // Cargados desde DB

// Empleados que por tipo de contrato NO cobran nocturnidad. A estos no se les
// enseña nada de nómina: ni nocturnas ni festivas, ni en el panel ni en el
// portal. Se carga de sac_config; si la clave no existe, lista vacía y todo
// funciona como antes.
let SIN_NOCTURNAS=[];
function cobraNocturnas(eid){return !SIN_NOCTURNAS.includes(eid)}

// Load sensitive data from Supabase after login
async function loadConfig(){
  try{
    const{data,error}=await db.from('sac_config').select('key,value');
    if(error)throw error;
    if(!data||!data.length){console.warn('No config data found in sac_config');return}
    for(const row of data){
      if(row.key==='HOLIDAYS')HOLIDAYS=row.value;
      else if(row.key==='employees')employees=row.value;
      else if(row.key==='ROTATION')ROTATION=row.value;
      else if(row.key==='AVAIL')AVAIL=row.value;
      else if(row.key==='HARD_ABS')HARD_ABS=row.value;
      else if(row.key==='PRE_ASSIGN'){
        // PRE_ASSIGN values need to be objects, not plain strings
        const pa={};
        for(const[k,v]of Object.entries(row.value)){
          pa[k]=typeof v==='string'?{type:v}:v;
        }
        PRE_ASSIGN=pa;
      }
      else if(row.key==='FIXED_SCHEDULES')FIXED_SCHEDULES=row.value;
      else if(row.key==='SIN_NOCTURNAS')SIN_NOCTURNAS=row.value||[];
    }
    invalidateStats();
    console.log('Config loaded:',data.length,'blocks');
  }catch(e){console.error('Failed to load config:',e)}
}

function getAssign(d,eid){
  const k=aKey(d,eid);if(state.assignments[k])return state.assignments[k];
  const abs=getAbsence(d,eid);if(abs)return{type:abs.type,isAbsence:true};
  const ds=fmtDate(d);
  const ha=HARD_ABS.find(a=>a.employee_id===eid&&a.start_date<=ds&&a.end_date>=ds);
  if(ha)return{type:ha.type,isAbsence:true};
  if(AVAIL[eid]){const _w=AVAIL[eid],_wins=Array.isArray(_w[0])?_w:[_w];if(!_wins.some(function(p){const s=p[0],e=p[1];return(!s||ds>=s)&&(!e||ds<=e)}))return{type:'inactive'}}
  if(isClosed(d))return{type:'closed'};
  if(PRE_ASSIGN[k])return PRE_ASSIGN[k];
  // Fixed schedules (non-rotating employees)
  if(FIXED_SCHEDULES[eid]){const fs=FIXED_SCHEDULES[eid][ds];return{type:fs||'free',fromRotation:true}}
  const cw=cycleWeek(d),dow=(d.getDay()+6)%7;
  if(ROTATION[eid]){const s=ROTATION[eid][cw][dow];return{type:s||'free',fromRotation:true}}
  return{type:'free'}
}
function getAbsence(d,eid){const ds=fmtDate(d);return state.absences.find(a=>a.employee_id===eid&&a.start_date<=ds&&(!a.end_date||a.end_date>=ds)&&a.status==='approved')}

async function setAssign(d,eid,shiftType,reason=''){
  const prev=getAssign(d,eid);
  state.assignments[aKey(d,eid)]={type:shiftType,modified:true,reason};
  checkAndCreateDebt(d,eid);
  addLog(eid,fmtDate(d),prev.type,shiftType,reason||'Cambio manual');
  onDataChanged();
  // El aviso de exito va DESPUES de la escritura. Antes se lanzaba sin
  // esperarla, asi que cuando Supabase fallaba se veia 'Turno actualizado' y
  // el error rojo encima medio segundo despues.
  const ok=await dbSaveAssignment(d,eid,shiftType,reason);
  if(ok)showToast('Turno actualizado: '+employees.find(e=>e.id===eid).name,'success');
}

// ===================== DEBT MANAGEMENT =====================
async function checkAndCreateDebt(d,eid){
  const m=getMonday(d),ws=fmtDate(m);let wd=0;
  for(let i=0;i<7;i++)if(isWorkDay(addDays(m,i),eid))wd++;
  if(wd>=6){
    const existing=state.dayDebts.find(db=>db.employee_id===eid&&db.week_str===ws&&!db.resolved);
    if(!existing){
      const debt={id:crypto.randomUUID(),employee_id:eid,owed_since:fmtDate(d),week_str:ws,reason:`${employees.find(e=>e.id===eid).name} trabajó ${wd} días (sem ${fmtShort(m)})`,resolved:false,resolved_date:null};
      state.dayDebts.push(debt);
      await dbSaveDebt(debt);
    }
  }
}
// Auto-detect debts from current week's rotation (runs on render)
function detectWeekDebts(){
  const dates=weekDates(state.currentWeekStart),ws=fmtDate(dates[0]);
  for(const emp of employees){
    let wd=0;for(let i=0;i<7;i++)if(isWorkDay(dates[i],emp.id))wd++;
    if(wd>=6){
      const debtId='auto_'+ws+'_'+emp.id;
      // Skip if dismissed or already exists
      if(state.dismissedDebts.has(debtId))continue;
      const anyExisting=state.dayDebts.find(db=>db.employee_id===emp.id&&db.week_str===ws);
      if(!anyExisting){
        const debt={id:debtId,employee_id:emp.id,owed_since:ws,week_str:ws,reason:`${emp.name} trabaja ${wd} días (sem ${fmtShort(dates[0])})`,resolved:false,resolved_date:null,auto:true};
        state.dayDebts.push(debt);
      }
    }
  }
}
async function resolveDebt(id){
  const d=state.dayDebts.find(x=>x.id===id);if(!d)return;
  d.resolved=true;d.resolved_date=fmtDate(new Date());
  state.dismissedDebts.add(id);
  // Remove from array entirely so it doesn't show up
  state.dayDebts=state.dayDebts.filter(x=>x.id!==id);
  if(!d.auto)await dbWrite(db.from('day_debts').update({resolved:true,resolved_date:d.resolved_date}).eq('id',id), 'actualizar la deuda');
  onDataChanged();showToast('Deuda compensada ✓','success');
}
function findBestDayToReturn(eid){
  const results=[];const t=new Date();
  for(let i=1;i<=42;i++){
    const d=addDays(t,i);if(isClosed(d))continue;
    const a=getAssign(d,eid);if(!a.type||!SHIFTS[a.type])continue;
    const{counts}=getDayCoverage(d);
    const sg=bandOf(a.type);
    const mn=COVERAGE_MIN[sg]||0;
    const excess=counts[sg]-mn;
    if(excess>0){
      // Verify freeing this day doesn't violate anything for this employee
      // Just needs excess coverage > 0
      results.push({date:d,shift:a.type,shiftName:SHIFTS[a.type].name,dayIdx:(d.getDay()+6)%7,excess,group:sg});
    }
    if(results.length>=5)break;
  }
  return results;
}

// Turnos elegibles a mano en los desplegables: excluye los personales
// (jesus_*) y los 17 horarios c_* marcados como hidden, que se asignan
// por importación, no desde la interfaz.
function selectableShifts(){return Object.entries(SHIFTS).filter(([k,s])=>!k.startsWith('jesus_')&&!s.hidden)}

// ===================== COVERAGE =====================
// Banda horaria de un turno, derivada de sus horas de inicio y fin.
// Reproduce exactamente la clasificación de los 8 turnos base y cubre además
// los 17 horarios personalizados c_*, que ninguna lista contemplaba.
//   1. termina a las 22:00 o más tarde  -> tarde    (afternoon_14_22, c_11002300)
//   2. empieza antes de las 12:00       -> morning
//   3. empieza entre las 12:00 y 14:00  -> mid      (mid, jesus_sat)
//   4. resto                            -> tarde
// El Medio es banda propia con mínimo 0 (COVERAGE_MIN.mid): NO suma al mínimo
// de tarde. Decisión de negocio de 2026-09-09.
function bandOf(t){
  const s=SHIFTS[t];
  if(!s)return null;
  if(s.end>=22)return 'tarde';
  if(s.start<12)return 'morning';
  if(s.start<14)return 'mid';
  return 'tarde';
}

function getDayCoverage(d){const c={morning:0,mid:0,afternoon:0},n={morning:[],mid:[],afternoon:[]};for(const e of employees){const a=getAssign(d,e.id);if(a.type&&SHIFTS[a.type]){const b=bandOf(a.type);if(b==='morning'){c.morning++;n.morning.push(e.name)}else if(b==='mid'){c.mid++;n.mid.push(e.name)}else{c.afternoon++;n.afternoon.push(e.name)}}}c.tarde=c.afternoon;n.tarde=n.afternoon;return{counts:c,names:n}}
function getCoverageStatus(d){const{counts}=getDayCoverage(d);const issues=[];if(counts.morning<COVERAGE_MIN.morning)issues.push({shift:'morning',have:counts.morning,need:COVERAGE_MIN.morning});if(counts.tarde<COVERAGE_MIN.tarde)issues.push({shift:'tarde',have:counts.tarde,need:COVERAGE_MIN.tarde});return{counts,issues,ok:issues.length===0}}

// ===================== VALIDATION =====================
function validate(d,eid,ns){
  const al=[],emp=employees.find(e=>e.id===eid);if(!emp||!ns||ns==='free'||!SHIFTS[ns])return al;
  if(emp.restrictions.includes(ns))al.push({type:'block',msg:`${emp.name} tiene restricción de ${SHIFTS[ns].name}`});
  if(getAbsence(d,eid))al.push({type:'block',msg:`${emp.name} tiene ausencia activa`});
  if(isClosed(d))al.push({type:'block',msg:'Día cerrado'});
  const prev=getAssign(addDays(d,-1),eid);if(prev.type&&SHIFTS[prev.type]){const r=(24-SHIFTS[prev.type].end)+SHIFTS[ns].start;if(r<12)al.push({type:'error',msg:`Descanso insuficiente: ${r}h entre ${SHIFTS[prev.type].name} y ${SHIFTS[ns].name} (mín 12h)`})}
  const next=getAssign(addDays(d,1),eid);if(next.type&&SHIFTS[next.type]){const r=(24-SHIFTS[ns].end)+SHIFTS[next.type].start;if(r<12)al.push({type:'error',msg:`Descanso insuficiente con día siguiente: ${r}h hasta ${SHIFTS[next.type].name} (mín 12h)`})}
  const con=getConsecutiveIfAssigned(d,eid);if(con>MAX_DIAS_SEGUIDOS)al.push({type:'block',msg:`${emp.name} llevaría ${con} días consecutivos (máx ${MAX_DIAS_SEGUIDOS})`});else if(con===MAX_DIAS_SEGUIDOS)al.push({type:'error',msg:`⚠ ${emp.name} llegaría a ${con} días consecutivos, el máximo`});
  const m=getMonday(d);let wwd=0;for(let i=0;i<7;i++){const wd=addDays(m,i);if(fmtDate(wd)===fmtDate(d)){wwd++;continue}if(isWorkDay(wd,eid))wwd++}const wf=7-wwd;
  if(wf<2)al.push({type:'error',msg:`${emp.name} solo tendría ${wf} día${wf!==1?'s':''} libre${wf!==1?'s':''} esta semana. Se generará deuda.`});
  return al
}

// ===================== SUBSTITUTION ENGINE =====================
function findCandidates(d,sn){
  // SOLO devuelve candidatos 100% legales: nunca propone a quien rompería
  // descanso (12h), libranza (>=2 libres/sem) o el máximo de días seguidos (MAX_DIAS_SEGUIDOS).
  const c=[];for(const emp of employees){
    const a=getAssign(d,emp.id);if(a.type!=='free')continue;if(emp.restrictions.includes(sn))continue;
    const v=validate(d,emp.id,sn);if(v.some(x=>x.type==='block'))continue; // restricción, ausencia, día cerrado, más días seguidos que el máximo
    // límite duro de descanso (12h) con el día anterior y el siguiente
    const prev=getAssign(addDays(d,-1),emp.id),next=getAssign(addDays(d,1),emp.id);
    if(prev.type&&SHIFTS[prev.type]&&((24-SHIFTS[prev.type].end)+SHIFTS[sn].start)<12)continue;
    if(next.type&&SHIFTS[next.type]&&((24-SHIFTS[sn].end)+SHIFTS[next.type].start)<12)continue;
    const m=getMonday(d);let wh=0,wwd=0;for(let i=0;i<7;i++){const wa=getAssign(addDays(m,i),emp.id);if(wa.type&&SHIFTS[wa.type]){wh+=8;wwd++}}
    if(wwd+1>5)continue; // límite duro de libranza: quedaría con menos de 2 días libres esa semana
    const con=getConsecutiveIfAssigned(d,emp.id),hd=getActiveDebts(emp.id).length>0; // con<=MAX_DIAS_SEGUIDOS garantizado (lo demás ya descartado)
    // puntuación: reparte la carga (menos horas primero) y aleja del límite de días seguidos
    let sc=wh;if(hd)sc+=150;if(con===MAX_DIAS_SEGUIDOS)sc+=130;else if(con===MAX_DIAS_SEGUIDOS-1)sc+=80;
    c.push({employee:emp,weekHours:wh,weekWorkDays:wwd,consecutive:con,wouldExceed5days:false,hasDebt:hd,hasRestWarning:false,score:sc})
  }c.sort((a,b)=>a.score-b.score);return c
}
function findSwapCandidates(d,sn){
  const c=[],cov=getDayCoverage(d);for(const emp of employees){
    const a=getAssign(d,emp.id);if(!a.type||!SHIFTS[a.type]||a.type===sn||a.isAbsence)continue;if(emp.restrictions.includes(sn))continue;
    const cs=a.type;const cg=bandOf(cs);const cm=COVERAGE_MIN[cg]||0;if(cov.counts[cg]<=cm)continue;
    const v=validate(d,emp.id,sn);if(v.some(x=>x.type==='block'))continue;
    c.push({employee:emp,currentShift:cs,hasRestWarning:v.some(x=>x.type==='error')})
  }return c
}

// ===================== CHANGELOG =====================
// Solo admin. changelog lleva los cambios de toda la plantilla y su politica
// es f3_admin_insert_changelog; desde el portal la escritura seria rechazada
// y el toast de dbWrite asustaria sin motivo. El trigger de auditoria de la
// base de datos sigue registrandolo todo por su cuenta, sea quien sea.
async function addLog(eid,date,from,to,reason){
  if (!esAdmin()) return;
  const entry={ts:new Date().toISOString(),employee_id:eid,date,from_val:from,to_val:to,reason,user_name:currentUser?.display_name||''};
  state.changelog.unshift(entry);
  await dbWrite(db.from('changelog').insert(entry), 'guardar el historial');
}

// ===================== NOMBRES DE MES =====================
const MONTHS=['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
const MONTHS_SHORT=['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];

// ===================== NÓMINA: NOCTURNAS Y FESTIVAS =====================
const NIGHT_HOURS={morning:0,mid:0,afternoon:1,closing:2,afternoon_14_22:0,jesus_fri:2,jesus_sat:0,jesus_sun:2};

// Horas nocturnas de un turno. Tramo 22:00-24:00 y la hora empezada cuenta
// entera (decisión de negocio del 2026-09-09). El mapa NIGHT_HOURS se conserva
// como excepciones: la fórmula reproduce sus 8 valores exactamente, y además
// cubre los 17 horarios c_*, que no estaban en el mapa y computaban 0.
//   c_15302315 (hasta 23:15) -> 2    c_15302300 (hasta 23:00) -> 1
function nightHoursOf(t){
  const s=SHIFTS[t];
  if(!s)return 0;
  return NIGHT_HOURS[t] ?? Math.max(0,Math.ceil(s.end-22));
}

function getMonthNightFestive(empId,year,month){
  // Sin nocturnidad por contrato: no se le calcula ni se le enseña nada.
  if(!cobraNocturnas(empId))return{nights:[],festives:[]};
  const daysInMonth=new Date(year,month+1,0).getDate();
  const nights=[],festives=[];
  for(let day=1;day<=daysInMonth;day++){
    const d=new Date(year,month,day,12);
    const ds=fmtDate(d);
    const a=getAssign(d,empId);
    const t=a.type;
    if(!t||!SHIFTS[t])continue;
    const nh=nightHoursOf(t);
    if(nh>0)nights.push({date:ds,shift:SHIFTS[t].time,hours:nh,auto:true});
    const hol=isHoliday(d);
    if(hol)festives.push({date:ds,shift:SHIFTS[t].time,hours:getShiftHours(t),holiday:hol,auto:true});
  }
  return{nights,festives};
}

// ===================== SUPABASE: ESCRITURAS Y AVISOS =====================
function showSaving(){const el=document.getElementById('savingIndicator');if(!el)return;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),1500)}
async function dbSaveAssignment(d,eid,type,reason){showSaving();return dbWrite(db.from('assignments').upsert({date:fmtDate(d),employee_id:eid,type,reason,modified_by:currentUser?.display_name||''}), 'guardar el turno')}
// Envuelve una escritura a Supabase: espera, mira el error y avisa.
// Antes casi ninguna escritura comprobaba el resultado: si Supabase fallaba,
// la interfaz decia "guardado" igualmente y el cambio se perdia al recargar.
// No se revierte el estado en memoria; eso es otra fase. Aqui solo se deja de
// mentir. Devuelve true/false por si algun dia se quiere encadenar.
async function dbWrite(consulta,queHacia){
  try{
    const{error}=await consulta;
    if(error){
      console.error('Supabase - '+queHacia+':',error.message||error);
      showToast('⚠ No se pudo '+queHacia,'error');
      return false;
    }
    return true;
  }catch(e){
    console.error('Supabase - '+queHacia+':',e);
    showToast('⚠ No se pudo '+queHacia+' (sin conexion)','error');
    return false;
  }
}

async function dbSaveDebt(debt){showSaving();await dbWrite(db.from('day_debts').insert(debt), 'guardar la deuda')}

// Lee una tabla entera sorteando el tope de 1.000 filas de PostgREST.
// assignments ronda las 3.100 filas: sin paginar, el portal solo veía un tercio
// del cuadrante y el resto salía como "Libre".
// El orden tiene que ser determinista (date + employee_id, que es la clave):
// ordenando solo por fecha, las filas del mismo día pueden barajarse entre
// páginas y perderse o duplicarse justo en los cortes.
async function dbSelectAll(tabla,{order=['date','employee_id'],columns='*'}={}){
  const filas=[];const paso=1000;
  for(let desde=0;;desde+=paso){
    let q=db.from(tabla).select(columns);
    for(const col of order)q=q.order(col);
    const{data,error}=await q.range(desde,desde+paso-1);
    if(error){console.error('dbSelectAll('+tabla+'):',error.message);break}
    if(!data||!data.length)break;
    for(const f of data)filas.push(f);
    if(data.length<paso)break;
  }
  return filas;
}

// Plantilla activa. La tabla employees es la fuente de verdad; de
// sac_config.employees solo se añaden los ids que no existan en la tabla, como
// red de seguridad. Esto solo lo hacía el panel: el portal se quedaba con
// sac_config y por eso enseñaba a gente ya dada de baja y no veía las altas
// nuevas, que se escriben en la tabla.
async function loadEmployees(){
  const deConfig=[...employees];
  const{data,error}=await db.from('employees').select('*').order('sort_order');
  // Si falla, antes se quedaba con sac_config.employees en silencio y nadie se
  // enteraba de que la plantilla mostrada podia estar desfasada.
  if(error){
    console.error('loadEmployees:',error.message);
    showToast('⚠ No se pudo leer la plantilla; se usa la copia de configuracion','error');
    return;
  }
  if(!data||!data.length){
    console.warn('loadEmployees: la tabla employees vino vacia; se usa la copia de sac_config');
    showToast('⚠ La tabla de empleados vino vacia; se usa la copia de configuracion','error');
    return;
  }
  const idsTabla=new Set(data.map(e=>e.id));
  const lista=data.filter(e=>e.active!==false).map(e=>({id:e.id,name:e.name,restrictions:e.restrictions||[],preferences:e.preferences||[],notes:e.notes||'',sort_order:e.sort_order}));
  for(const e of deConfig)if(!idsTabla.has(e.id))lista.push(e);
  employees=lista;
}

function showToast(msg,type='success'){const t=document.getElementById('toast');t.textContent=msg;t.className='toast '+type+' show';setTimeout(()=>t.classList.remove('show'),3500)}
