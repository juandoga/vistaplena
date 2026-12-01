// Vista Plena — recoge titulares por RSS y los agrupa en historias.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// Solo las tareas programadas pueden ejecutar esta función: traen la cabecera x-interna con la clave interna,
// cuya huella SHA-256 está en la tabla privada «ajustes» (clave_interna_sha256). La clave pública de la web no basta.
async function esInterna(req: Request): Promise<boolean> {
  const v = req.headers.get("x-interna") ?? "";
  if (!v) return false;
  const h = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  const { data } = await db.from("ajustes").select("valor").eq("nombre", "clave_interna_sha256").maybeSingle();
  return !!data?.valor && data.valor === h;
}
const noInterna = () => new Response(JSON.stringify({ error: "Solo para tareas internas" }), { status: 401, headers: { "Content-Type": "application/json" } });
const VENTANA_H = 48;

// ---------- RSS ----------
type Item = { titulo: string; url: string; resumen: string; publicado: Date; imagen?: string };

// Foto que el propio medio publica con la noticia (media:content, enclosure, image:loc o la primera <img>).
function imagenDe(b: string): string | undefined {
  const m = b.match(/<media:(?:content|thumbnail)[^>]*url="([^"]+\.(?:jpe?g|png|webp|gif)[^"]*)"/i)
    ?? b.match(/<media:(?:content|thumbnail)[^>]*medium="image"[^>]*url="([^"]+)"/i)
    ?? b.match(/<media:(?:content|thumbnail)[^>]*url="([^"]+)"[^>]*medium="image"/i)
    ?? b.match(/<enclosure[^>]*url="([^"]+\.(?:jpe?g|png|webp)[^"]*)"/i)
    ?? b.match(/<enclosure[^>]*type="image[^"]*"[^>]*url="([^"]+)"/i)
    ?? b.match(/<image:loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/i)
    ?? decodeEntities(b).match(/<img[^>]*src="(https?:[^"]+)"/i);
  const u = m ? decodeEntities(m[1]).trim() : "";
  return u.startsWith("http") && !/\.(mp4|m3u8|mp3|webm|mov)(\?|$)/i.test(u) ? u : undefined;
}

function decodeEntities(s: string) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
const strip = (s: string) => decodeEntities(decodeEntities(s)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function tag(block: string, name: string) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : "";
}
function parse(xml: string): Item[] {
  const out: Item[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  for (const b of blocks) {
    const titulo = strip(tag(b, "title"));
    let url = strip(tag(b, "link"));
    if (!url) url = (b.match(/<link[^>]*href="([^"]+)"/i) ?? [])[1] ?? strip(tag(b, "guid"));
    const fecha = strip(tag(b, "pubDate") || tag(b, "dc:date") || tag(b, "published") || tag(b, "updated"));
    const resumen = strip(tag(b, "description") || tag(b, "summary") || tag(b, "content")).slice(0, 400);
    const d = fecha ? new Date(fecha) : new Date();
    if (titulo && url.startsWith("http")) out.push({ titulo, url, resumen, publicado: isNaN(+d) ? new Date() : d, imagen: imagenDe(b) });
  }
  if (!out.length) {
    // Sitemap de noticias de Google (<url> con <news:title>): lo usan medios sin RSS, como La Razón u Onda Cero.
    // Los sitemaps pueden traer más de mil entradas: con las 200 primeras (las más recientes) basta.
    for (const u of (xml.match(/<url>[\s\S]*?<\/url>/gi) ?? []).slice(0, 200)) {
      const titulo = strip(tag(u, "news:title"));
      const url = strip(tag(u, "loc"));
      const fecha = strip(tag(u, "news:publication_date") || tag(u, "lastmod"));
      const d = fecha ? new Date(fecha) : new Date();
      if (titulo && url.startsWith("http")) out.push({ titulo, url, resumen: "", publicado: isNaN(+d) ? new Date() : d, imagen: imagenDe(u) });
    }
  }
  return out;
}
// Portada en HTML: último recurso para medios sin RSS ni sitemap (p. ej. Público).
// Se toman los enlaces a noticias del propio dominio con un texto de titular razonable.
function parsePortada(html: string, base: string): Item[] {
  const host = new URL(base).host;
  const vistos = new Set<string>(), out: Item[] = [];
  for (const m of html.matchAll(/<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    let url: string;
    try { url = new URL(m[1], base).href; } catch { continue; }
    if (new URL(url).host !== host || vistos.has(url)) continue;
    const titulo = strip(m[2]);
    if (titulo.length < 35 || titulo.length > 220 || !/[\/-]\d{3,}|\.html?$/.test(url)) continue;
    // Si la dirección lleva la fecha (/20261016/ o /2026/10/16/), se usa: así una noticia de hace días no entra como nueva
    const f = url.match(/\/(20\d\d)(?:\/)?(\d\d)(?:\/)?(\d\d)\//);
    let publicado = new Date();
    if (f) {
      const d = new Date(`${f[1]}-${f[2]}-${f[3]}T12:00:00+02:00`);
      if (!isNaN(+d)) {
        if (Date.now() - +d > 2 * 864e5) continue; // de hace más de dos días: no es noticia del momento
        if (d.toDateString() !== new Date().toDateString()) publicado = d;
      }
    }
    vistos.add(url);
    out.push({ titulo, url, resumen: "", publicado });
    if (out.length >= 60) break;
  }
  return out;
}
// Algunos medios rechazan lectores desconocidos: si falla, se reintenta como navegador normal.
const AGENTES = ["Mozilla/5.0 (Vista Plena lector RSS)", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36"];
async function leerUno(entrada: string): Promise<Item[]> {
  const esPortada = entrada.startsWith("html:");
  const rss = esPortada ? entrada.slice(5) : entrada;
  let ultimo = "";
  for (const ua of AGENTES) {
    const r = await fetch(rss, { headers: { "User-Agent": ua, "Accept": "application/rss+xml, application/xml, text/xml, */*" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) { ultimo = `HTTP ${r.status}`; continue; }
    const buf = new Uint8Array(await r.arrayBuffer());
    const head = new TextDecoder("latin1").decode(buf.slice(0, 300));
    const cs = (r.headers.get("content-type")?.match(/charset=([\w-]+)/i) ?? head.match(/encoding="([\w-]+)"/i) ?? [])[1] ?? "utf-8";
    let txt: string;
    try { txt = new TextDecoder(cs.toLowerCase()).decode(buf); } catch { txt = new TextDecoder().decode(buf); }
    const items = esPortada ? parsePortada(txt, rss) : parse(txt);
    if (items.length) return items;
    ultimo = "sin noticias en el feed";
  }
  throw new Error(ultimo);
}
// Un medio puede tener varios canales (portada, política...) separados por espacios.
// Opciones (20/11), en la misma lista separadas por espacios:
//   solo:/es/      solo titulares cuya dirección contiene ese texto (p. ej. la edición en castellano)
//   solo:castellano  descarta titulares en euskera o francés (el canal en castellano de naiz.eus los mezcla)
// Los canales de Google News («site:medio») sirven para medios que bloquean la lectura: se quita « - Medio» del titular.
const ES = /(^|[\s«"'‘(])(de|la|el|en|los|las|con|por|para|que|del|una|un|se|su|al|y|a|sobre|tras|contra)(?=[\s,.:;»"'’)]|$)/;
const OTRA = /(^|[\s«"'‘(])(le|les|des|du|et|est|aux|eta|ez|bat|beste|egin|behar|dira|baina|dela|duela|ere)(?=[\s,.:;»"'’)]|$)/;
const enCastellano = (t: string) => ES.test(t) && !OTRA.test(t);
async function leer(rss: string): Promise<Item[]> {
  const partes = rss.split(/\s+/).filter(Boolean);
  const solo = partes.filter((p) => p.startsWith("solo:")).map((p) => p.slice(5));
  const castellano = solo.includes("castellano");
  const urls = partes.filter((p) => !p.startsWith("solo:"));
  const res = await Promise.allSettled(urls.map(leerUno));
  let items = res.flatMap((r) => r.status === "fulfilled" ? r.value : []);
  if (!items.length) throw (res.find((r) => r.status === "rejected") as PromiseRejectedResult)?.reason ?? new Error("sin noticias");
  const rutas = solo.filter((t) => t !== "castellano");
  if (rutas.length) items = items.filter((i) => rutas.some((t) => i.url.includes(t)));
  if (castellano) items = items.filter((i) => enCastellano(i.titulo));
  for (const i of items) if (i.url.startsWith("https://news.google.com/")) i.titulo = i.titulo.replace(/\s+-\s+[^-]{2,40}$/, "");
  const vistos = new Set<string>();
  return items.filter((i) => !vistos.has(i.url) && vistos.add(i.url));
}

// ---------- Palabras clave ----------
const VACIAS = new Set(("a al algo algun alguna algunas alguno algunos ante antes aqui asi aun aunque bajo bien cada casi como con contra cual cuales cuando de del desde donde dos el ella ellas ellos en entre era es esa ese eso esta este esto estos estas ha hace hacen hacia han hasta hay la las le les lo los mas me mi muy nada ni no nos nuestra o os otra otro otros para pero poco por porque que quien se ser si sin sino sobre son su sus tambien tan tanto te tiene tienen todo todos tras tu un una unas uno unos y ya yo " +
  "ultima hora directo video videos foto fotos claves asi dice dicen segun hoy ayer manana ano anos dia dias tras sera puede pueden quiere nuevo nueva nuevos gran grandes primer primera ultimo ultimos mejor mejores peor vez veces horas minutos solo cosas cosa forma hacer hecho tener esto estas despues mientras ademas entonces debe deben the of in and noticias espana espanol espanola " +
  "uno dos tres cuatro cinco seis siete ocho nueve diez once doce veinte treinta cien ciento mil millon millones persona personas detenido detenidos detenida detenidas detienen herido heridos herida heridas muere mueren muerto muertos muerta hombre hombres mujer mujeres joven jovenes vecino vecinos vecina grave graves anuncia nuevas otras").split(/\s+/));
function palabras(t: string): string[] {
  const norm = t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const set = new Set<string>();
  for (const w of norm.split(/[^a-z0-9]+/)) {
    if (!w || VACIAS.has(w)) continue;
    if (/^\d+$/.test(w) ? w.length < 2 : w.length < 4) continue;
    set.add(w.length > 6 ? w.slice(0, 6) : w); // raíz aproximada
  }
  return [...set];
}

// Secciones que no se recogen: ediciones locales de los medios nacionales (comparar su cobertura no tiene sentido
// y además multiplican los titulares de quien más ediciones tiene), opinión, y secciones de compras, virales o pasatiempos.
// Las secciones regionales colgadas de «España» (abc.es/espana/extremadura/…) sí se recogen: ahí van noticias
// de alcance nacional que ocurren en una región (p. ej. el caso de la jueza Biedma, en Badajoz).
const REGIONES = "emisoras|local|autonomias|c?madrid|comunidad-de-madrid|andalucia|sevilla|malaga|cordoba|" +
  "cataluna|catalunya|barcelona|comunidad-valenciana|comunitat-valenciana|valencia|castillayleon|castilla-y-leon|castilla-leon|castillalamancha|" +
  "castilla-la-mancha|toledo|aragon|galicia|euskadi|pais-vasco|bizkaia|gipuzkoa|murcia|region-de-murcia|baleares|illes-balears|canarias|asturias|" +
  "cantabria|navarra|extremadura|la-rioja|ceuta|melilla";
const SECCIONES = // opinión: son columnas y editoriales, no noticias
  "opinion|opiniones|editorial|editoriales|tribuna|tribunas|columnistas|blogs|cartas-al-director|" +
  "empresas-al-dia|patrocinado|contenido-patrocinado|branded|publirreportaje|comprar|compras|ofertas|videojuegos|tecnologia-consumo|curiosidades|virales|horoscopo|loterias?";
const FUERA = new RegExp(`^https?://[^/]+/(?:(?:es/)?(?:${REGIONES})|(?:es/|espana/)?(?:${SECCIONES}))(?:/|$)`, "i");


// ---------- Depuración de historias ----------
// Una historia debe contar UN hecho. Si a lo largo de las horas se le han ido pegando titulares de otros hechos
// (p. ej. «la huelga general por la vivienda» acabó con «los médicos aplazan su huelga» o «el Barça pide aplazar
// un partido»), aquí se detectan y se sacan, para que se reagrupen en su propia historia.
// Método: se buscan los titulares más centrales (núcleo duro, por parecido entre pares) y su vocabulario común.
// Cada titular se mide por la parte de su peso que es vocabulario del hecho (las palabras raras pesan más).
// Los que no llegan al umbral salen. ?fase=depurar&probar=1 solo informa; &historia=ID revisa una sola; &dias=N (por defecto 2).
const UMBRAL_DEP_DEF = 0.2, UMBRAL_FIRMA_DEF = 0.35;
async function depurar(url: URL) {
  const UMBRAL_DEP = Number(url.searchParams.get("umbral") || UMBRAL_DEP_DEF);
  const UMBRAL_FIRMA = Number(url.searchParams.get("umbral_firma") || UMBRAL_FIRMA_DEF);
  const probar = url.searchParams.get("probar") === "1";
  // marcar=1: no saca nada; deja los titulares dudosos en «historias_dudosas» para que se decida en la gestión
  const marcar = url.searchParams.get("marcar") === "1";
  const unaH = Number(url.searchParams.get("historia") || 0);
  const dias = Math.min(14, Number(url.searchParams.get("dias") || 2));
  const desdeD = new Date(Date.now() - dias * 864e5).toISOString();
  let qh = db.from("historias").select("id, titulo, actualizada, titulo_fijo");
  qh = unaH ? qh.eq("id", unaH) : qh.gte("actualizada", desdeD);
  const { data: hs } = await qh.limit(2000);
  if (!hs?.length) return { historias: 0 };
  // Artículos de esas historias
  const ids = hs.map((h) => h.id);
  const arts: any[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    for (let p = 0; p < 10; p++) {
      const { data } = await db.from("articulos").select("id, historia_id, medio_id, titulo, resumen, palabras, publicado").in("historia_id", ids.slice(i, i + 150)).order("id").range(p * 1000, p * 1000 + 999);
      arts.push(...(data ?? []));
      if (!data || data.length < 1000) break;
    }
  }
  // Titulares que ya se dieron por buenos (en la gestión o, desde el 11/11, la IA): no se vuelven a proponer ni a sacar
  const buenos = new Set<number>();
  for (let i = 0; i < arts.length; i += 300) {
    const { data } = await db.from("historias_dudosas").select("articulo_id").eq("decision", "bien").in("articulo_id", arts.slice(i, i + 300).map((a) => a.id));
    for (const d of data ?? []) buenos.add(d.articulo_id);
  }
  // Frecuencia de cada palabra en los titulares del mismo periodo (para saber cuáles son raras)
  const minPub = arts.reduce((m, a) => Math.min(m, +new Date(a.publicado)), Date.now());
  const base: any[] = [];
  for (let p = 0; p < 25; p++) {
    const { data } = await db.from("articulos").select("titulo").gte("publicado", new Date(minPub - 864e5).toISOString()).order("id").range(p * 1000, p * 1000 + 999);
    base.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const df = new Map<string, number>();
  for (const b of base) for (const w of palabras(b.titulo)) df.set(w, (df.get(w) ?? 0) + 1);
  const N = base.length || 1;
  const peso = (w: string) => Math.log((N + 1) / ((df.get(w) ?? 0) + 1));
  for (const a of arts) { const t = palabras(a.titulo); a.w = t.length >= 2 ? t : (a.palabras ?? []); a.tot = a.w.reduce((s: number, w: string) => s + peso(w), 0) || 1; a.set = new Set(a.w); }
  const sim = (a: any, b: any) => { let c = 0; for (const w of a.w) if (b.set.has(w)) c += peso(w); return c / Math.min(a.tot, b.tot); };
  const porH = new Map<number, any[]>();
  for (const a of arts) { const l = porH.get(a.historia_id) ?? []; l.push(a); porH.set(a.historia_id, l); }
  const informe: any[] = [];
  let sacados = 0, revisadas = 0;
  for (const h of hs) {
    const L = porH.get(h.id) ?? [];
    if (L.length < 4) continue;
    revisadas++;
    const S = L.map((a) => L.map((b) => (a === b ? 0 : sim(a, b))));
    const centralidad = S.map((fila) => fila.reduce((x, y) => x + y, 0) / (L.length - 1));
    // Núcleo duro: los titulares más centrales (como mucho 10, y como mucho un tercio de la historia).
    // Cada titular se compara con ese núcleo duro, no con el grupo entero: así un bloque de titulares de otro hecho
    // no se apoya en sí mismo para quedarse.
    const k = Math.max(3, Math.min(10, Math.floor(L.length / 3)));
    const duro = centralidad.map((c, i) => ({ c, i })).sort((x, y) => y.c - x.c).slice(0, k).map((x) => x.i);
    // Vocabulario del hecho: palabras que están en al menos el 40 % del núcleo duro
    const cuentaV = new Map<string, number>();
    for (const j of duro) for (const w of L[j].w) cuentaV.set(w, (cuentaV.get(w) ?? 0) + 1);
    const vocab = new Set([...cuentaV].filter(([, c]) => c >= Math.max(2, Math.ceil(duro.length * 0.4))).map(([w]) => w));
    // Cobertura: qué parte del titular (por peso) es vocabulario del hecho. Un titular de otro hecho trae palabras
    // propias de peso («Barça», «UEFA», «médicos», «paros indefinidos») que el hecho no tiene, y su cobertura baja.
    const media = (i: number) => { let c = 0; for (const w of L[i].w) if (vocab.has(w)) c += peso(w); return Math.round(100 * c / L[i].tot) / 100; };
    // Firma de otro hecho: el titular trae 2 o más palabras raras que no son del hecho y que se repiten juntas
    // en otros 2 titulares de la historia (p. ej. «médicos», «aplazan», «indefinida»; o «Barça», «UEFA», «Arsenal»).
    const RARA_D = Math.log((N + 1) / (N / 40 + 1));
    const firma = (i: number) => {
      const nuevas = L[i].w.filter((w: string) => !vocab.has(w) && peso(w) >= RARA_D);
      if (nuevas.length < 2) return false;
      let otros = 0;
      for (let j = 0; j < L.length; j++) if (j !== i && nuevas.filter((w: string) => L[j].set.has(w)).length >= 2) otros++;
      return otros >= 2;
    };
    // Palabra ancla: la del vocabulario del hecho que más titulares de la historia comparten («huelga», «Biedma»)
    let ancla = "", maxA = 0;
    for (const w of vocab) { const c = L.filter((a) => a.set.has(w)).length; if (c > maxA) { maxA = c; ancla = w; } }
    // Sale si casi nada del titular es del hecho, o si es poco y además trae la firma de otro hecho o no nombra el ancla
    const sale = (i: number) => !buenos.has(L[i].id) && (media(i) < UMBRAL_DEP || (media(i) < UMBRAL_FIRMA && (firma(i) || (!!ancla && !L[i].set.has(ancla)))));
    const motivo = (i: number) => media(i) < UMBRAL_DEP ? "casi nada del titular es del hecho" : firma(i) ? "parece otro hecho que se ha colado" : "no nombra lo principal de la historia";
    const nucleo = new Set<number>([...duro, ...L.map((_, i) => i).filter((i) => !sale(i))]);
    if (url.searchParams.get("todo") === "1" && unaH) informe.push({ puntuaciones: L.map((a, i) => `${sale(i) ? "SALE" : "queda"} ${media(i)}${firma(i) ? " firma" : ""} · ${a.titulo}`).sort() });
    const fuera = L.filter((_, i) => !nucleo.has(i));
    if (!fuera.length) continue;
    // Titular de la historia: el más central del núcleo
    const centro = [...nucleo].sort((x, y) => centralidad[y] - centralidad[x])[0];
    informe.push({ historia: h.id, titulo_antes: h.titulo, titulo_despues: L[centro].titulo, quedan: nucleo.size, salen: fuera.length,
      ejemplos_salen: L.map((a, i) => ({ a, i })).filter((x) => !nucleo.has(x.i)).slice(0, 8).map((x) => `${media(x.i)} · ${x.a.titulo}`) });
    if (marcar) {
      const filas = L.map((a, i) => ({ a, i })).filter((x) => !nucleo.has(x.i))
        .map((x) => ({ articulo_id: x.a.id, historia_id: h.id, puntuacion: media(x.i), motivo: motivo(x.i) }));
      await db.from("historias_dudosas").upsert(filas, { onConflict: "articulo_id", ignoreDuplicates: true });
    } else if (!probar) {
      // Si se queda con un solo medio, la historia deja de verse (hace falta 2 o más); sus artículos vuelven a quedar sueltos
      await db.from("articulos").update({ historia_id: null }).in("id", fuera.map((a) => a.id));
      await db.from("historia_vetos").upsert(fuera.map((a) => ({ articulo_id: a.id, historia_id: h.id })), { onConflict: "articulo_id,historia_id", ignoreDuplicates: true });
      const top = new Map<string, number>(); for (const i of nucleo) for (const w of L[i].w) top.set(w, (top.get(w) ?? 0) + 1);
      // Un título elegido por la IA o a mano (titulo_fijo) no se cambia
      await db.from("historias").update({ ...(h.titulo_fijo ? {} : { titulo: L[centro].titulo, resumen: L[centro].resumen }), palabras: [...top.entries()].sort((x, y) => y[1] - x[1]).slice(0, 40).map((e) => e[0]) }).eq("id", h.id);
    }
    sacados += fuera.length;
  }
  informe.sort((x, y) => y.salen - x.salen);
  return { probar, marcar, revisadas, con_cambios: informe.length, articulos_que_salen: sacados, umbral: UMBRAL_DEP, detalle: informe.slice(0, unaH ? 1 : 40) };
}


// ---------- Temas que no son asuntos públicos ----------
// Vista Plena compara cómo cubre cada lado los asuntos públicos. Deportes, sorteos, famosos, televisión, el tiempo,
// moda, gastronomía, viajes o motor no tienen esa dimensión: falsean la barra (la izquierda apenas tiene secciones de
// deportes) y empeoran la agrupación. No se recogen, salvo que el titular toque un asunto público
// («el Barça pide aplazar el partido por la huelga general», «la gestión de la DANA»).
const LIGERA_URL = /\/(deportes?|futbol|baloncesto|tenis|motor|formula-?1|motogp|ciclismo|laotraliga|golf|toros|gente|famosos|corazon|cool|chic|lifestyle|estilo|moda|belleza|vanitatis|television|tv|series|cine-y-series|el-?tiempo|tiempo|meteorologia|loterias?|horoscopo|viajes|gastronomia|recetas|videojuegos|gadgets|moviles)(\/|$)/i;
const LIGERA_TIT = /(loter[ií]a|sorteo|bonoloto|euromillones|la primitiva|super ?once|triplex|cup[oó]n (diario|de la once)|cuponazo|eurojackpot|quiniela|hor[oó]scopo|el tiempo (hoy|de este|para|en)|previsi[oó]n del tiempo)/i;
const PUBLICO = /(gobierno|ministr|congreso|senado|parlament|psoe|\bpp\b|\bvox\b|sumar|podemos|s[aá]nchez|feij[oó]o|abascal|\bley\b|decreto|tribunal|\bjuez|jueza|fiscal|huelga|protest|manifestaci|sindicat|elecciones|ayuntamiento|alcald|generalitat|xunta|junta de|israel|gaza|ucrania|rusia|inmigra|migrant|vivienda|impuesto|hacienda|corrupci|imputad|investigad|\bdana\b|racism|machis|violencia de g[eé]nero|casa real|\brey\b|monarqu)/i;
// Opinión (columnas, tribunas, editoriales, blogs): no es información sobre un hecho, así que no se agrupa ni se compara
const OPINION_URL = /\/(opinion|opini%c3%b3n|tribunas?|editoriales?|columnas?|columnistas|blogs?|firmas|cartas-al-director|el-?subjetivo|analisis-de-opinion)(\/|$)/i;
const esLigera = (titulo: string, url: string) => OPINION_URL.test(url) || ((LIGERA_URL.test(url) || LIGERA_TIT.test(titulo)) && !PUBLICO.test(titulo));

// ---------- Programa principal ----------
// El trabajo se hace en dos fases para no superar el límite de cálculo de cada ejecución:
// ?fase=leer descarga los titulares; ?fase=agrupar los junta en historias.
Deno.serve(async (req) => {
  if (!(await esInterna(req))) return noInterna();
  const fase = new URL(req.url).searchParams.get("fase") ?? "todo";
  if (fase === "depurar") return new Response(JSON.stringify(await depurar(new URL(req.url)), null, 1), { headers: { "Content-Type": "application/json" } });
  const informe: Record<string, string | number> = {};
  // Los medios «en espera» (20/11) se leen, pero sus titulares van a articulos_espera: no se publican ni cuentan
  // hasta que tengan etiqueta. Sirven para medir qué noticias eligen.
  const { data: medios } = await db.from("medios").select("*").or("activo.eq.true,espera.eq.true");
  const desde = Date.now() - VENTANA_H * 3600e3;
  if (fase !== "agrupar" && fase !== "simular") {

  // 1. Leer feeds en paralelo
  await Promise.all((medios ?? []).map(async (m) => {
    try {
      // Como mucho 50 titulares por medio y lectura: así nadie pesa más por publicar más.
      // Se descartan las ediciones locales y las secciones de compras o pasatiempos (ver FUERA).
      const items = (await leer(m.rss)).filter((i) => +i.publicado >= desde && +i.publicado <= Date.now() + 3600e3 && !FUERA.test(i.url) && !esLigera(i.titulo, i.url))
        .sort((x, y) => +y.publicado - +x.publicado).slice(0, 50);
      if (items.length) {
        if (!m.activo) {
          await db.from("articulos_espera").upsert(items.map((i) => ({
            medio_id: m.id, titulo: i.titulo, url: i.url, resumen: i.resumen || null,
            publicado: i.publicado.toISOString(), palabras: palabras(i.titulo + " " + i.resumen.slice(0, 160)),
          })), { onConflict: "url", ignoreDuplicates: true });
        } else {
        await db.from("articulos").upsert(items.map((i) => ({
          medio_id: m.id, titulo: i.titulo, url: i.url, resumen: i.resumen || null,
          publicado: i.publicado.toISOString(), palabras: palabras(i.titulo + " " + i.resumen.slice(0, 160)), imagen: i.imagen ?? null,
        })), { onConflict: "url", ignoreDuplicates: true });
        // Completa la foto de artículos que ya teníamos guardados sin ella
        const conFoto = items.filter((i) => i.imagen).map((i) => ({ url: i.url, imagen: i.imagen }));
        if (conFoto.length) await db.rpc("poner_imagenes", { datos: conFoto });
        }
      }
      await db.from("medios").update({ ultima_lectura: new Date().toISOString(), ultimo_error: null }).eq("id", m.id);
      informe[m.nombre] = items.length;
    } catch (e) {
      await db.from("medios").update({ ultimo_error: String(e).slice(0, 200) }).eq("id", m.id);
      informe[m.nombre] = "ERROR " + String(e).slice(0, 80);
    }
  }));
  if (fase === "leer") return new Response(JSON.stringify({ medios: informe }, null, 1), { headers: { "Content-Type": "application/json" } });
  }

  // 2. Agrupar artículos sin historia
  const desdeISO = new Date(desde).toISOString();
  // La API devuelve como mucho 1000 filas por petición: se pide por páginas.
  const recientes: any[] = [];
  for (let p = 0; p < 10; p++) {
    const { data } = await db.from("articulos").select("id, medio_id, historia_id, titulo, url, resumen, palabras, publicado")
      .gte("publicado", desdeISO).order("id").range(p * 1000, p * 1000 + 999);
    recientes.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  recientes.sort((x, y) => +new Date(x.publicado) - +new Date(y.publicado));
  // Para comparar se usan solo las palabras del titular: la entradilla mete palabras de contexto
  // («los favoritos», «el año pasado») que acercan noticias distintas. Si el titular tiene menos de 3, se usa lo guardado.
  const simular = fase === "simular", antigua = simular && new URL(req.url).searchParams.has("antigua"); // antigua: compara con el método anterior
  if (!antigua) for (const a of recientes) { const t = palabras(a.titulo); if (t.length >= 3) a.palabras = t; }
  if (simular) for (const a of recientes) a.historia_id = null;
  // Los directos ("en directo", "última hora") mezclan muchos temas: no se agrupan.
  const esDirecto = (t: string) => /(en directo|directo:|última hora|ultima hora|minuto a minuto|horóscopo|noticias de hoy|resumen de noticias|lotería|sorteo|el tiempo hoy)/i.test(t);
  const arts = recientes.filter((a) => !esDirecto(a.titulo) && !esLigera(a.titulo, a.url) && a.palabras.length >= 3);
  const orient = new Map((medios ?? []).map((m) => [m.id, m.orientacion]));

  // Peso de cada palabra: las raras (nombres propios, temas concretos) cuentan más que las comunes.
  const df = new Map<string, number>();
  for (const a of arts) for (const w of a.palabras) df.set(w, (df.get(w) ?? 0) + 1);
  const N = arts.length || 1;
  const peso = (w: string) => Math.log((N + 1) / ((df.get(w) ?? 0) + 1));
  // Palabra «poco frecuente»: aparece en menos de 1 de cada 40 titulares recientes
  const RARA = Math.log((N + 1) / (N / 40 + 1));

  // Grupo = una historia. «ultimo»: hora del artículo más reciente. «padre»: la historia de la que se separó por traer un hecho nuevo.
  type Grupo = { id: number | null; palabras: Map<string, number>; ids: number[]; medios: Set<number>; primero: number; ultimo: number; padre: Grupo | null };
  const grupos = new Map<string, Grupo>();
  const grupoNuevo = (padre: Grupo | null = null): Grupo => ({ id: null, palabras: new Map(), ids: [], medios: new Set(), primero: Infinity, ultimo: 0, padre });
  // Índice palabra → grupos que la contienen: así cada artículo solo se compara con grupos que comparten alguna palabra.
  const indice = new Map<string, Set<Grupo>>();
  const anadir = (g: Grupo, a: any) => {
    for (const w of a.palabras) {
      g.palabras.set(w, (g.palabras.get(w) ?? 0) + 1);
      let s = indice.get(w); if (!s) indice.set(w, s = new Set()); s.add(g);
    }
    g.ids.push(a.id); g.medios.add(a.medio_id); g.ultimo = Math.max(g.ultimo, +new Date(a.publicado)); g.primero = Math.min(g.primero, +new Date(a.publicado));
  };
  for (const a of arts) if (a.historia_id) {
    const k = "h" + a.historia_id;
    let g = grupos.get(k);
    if (!g) { g = { ...grupoNuevo(), id: a.historia_id }; grupos.set(k, g); }
    anadir(g, a);
  }
  // «primero» tiene que ser el comienzo real de la historia, no su titular más antiguo de la ventana de 48 horas:
  // si no, una noticia grande que lleva días abierta (Urda, octubre de 2026) parece siempre recién empezada,
  // la regla de las 24 horas no se aplica nunca y se va tragando los hechos de los días siguientes.
  {
    const ids = [...grupos.values()].map((g) => g.id!).filter(Boolean);
    for (let i = 0; i < ids.length; i += 150) {
      const { data } = await db.from("historias").select("id, creada").in("id", ids.slice(i, i + 150));
      for (const h of data ?? []) { const g = grupos.get("h" + h.id); if (g && h.creada) g.primero = Math.min(g.primero, +new Date(h.creada)); }
    }
  }
  // Una historia solo admite titulares nuevos si se ha movido en las últimas 12 horas
  const VIVA = 12 * 3600e3;
  // Ni se añaden titulares ni se juntan historias con más de 24 horas de diferencia desde su primer titular
  const DIA = 24 * 3600e3;
  // Titulares sacados a mano de una historia (gestión): nunca vuelven a ella
  const vetos = new Set<string>();
  {
    const { data } = await db.from("historia_vetos").select("articulo_id, historia_id").gte("creado", new Date(Date.now() - 3 * 864e5).toISOString());
    for (const v of data ?? []) vetos.add(v.articulo_id + "-" + v.historia_id);
  }
  // Parecido entre dos titulares: comparten 2 o más palabras, una de ellas poco frecuente, y lo compartido pesa
  // al menos un 35 % del titular nuevo
  const porIdA = new Map(arts.map((x) => [x.id, x]));
  const pareceA = (a: any, b: any) => {
    if (!b) return false;
    const sb = new Set(b.palabras);
    let comp = 0, n = 0, raras = 0, tot = 0;
    for (const w of a.palabras) { tot += peso(w); if (sb.has(w)) { comp += peso(w); n++; if (peso(w) >= RARA) raras++; } }
    return n >= 2 && raras >= 1 && comp / (tot || 1) >= 0.35;
  };
  // Historia de la que salió cada artículo «con novedad»: si nadie más cuenta esa novedad, vuelve a ella
  const deDonde = new Map<number, Grupo>();
  let nuevos = 0, separados = 0;
  for (const a of arts) {
    if (a.historia_id) continue;
    const t = +new Date(a.publicado);
    const total = a.palabras.reduce((s: number, w: string) => s + peso(w), 0) || 1;
    const candidatos = new Set<Grupo>();
    for (const w of a.palabras) for (const g of indice.get(w) ?? []) candidatos.add(g);
    // Lo que el titular tiene en común con el grupo
    const parecido = (g: Grupo) => {
      // Solo cuentan las palabras que aparecen en al menos un 25 % de los artículos del grupo:
      // así una historia grande no se traga noticias vecinas que comparten una palabra suelta.
      const minimo = Math.max(1, Math.ceil(g.ids.length * 0.25));
      let comp = 0, n = 0, raras = 0;
      for (const w of a.palabras) if ((g.palabras.get(w) ?? 0) >= minimo) { comp += peso(w); n++; if (peso(w) >= RARA) raras++; }
      const score = comp / total;
      // Además tiene que compartir al menos una palabra poco frecuente (un nombre, un dato, un tema concreto):
      // dos titulares que solo coinciden en «PSOE» o «Gobierno» no tienen por qué hablar de lo mismo.
      if (!(raras >= 1 && ((n >= 3 && score >= 0.4) || (n >= 2 && score >= 0.6)))) return 0;
      // Historias pequeñas (2 a 8 titulares): el titular tiene que parecerse a la mitad o más de ellos, no solo a uno.
      // Sin esto se encadenan hechos distintos: «huelga general en noviembre» → «elecciones del 29 de noviembre»
      // → «los médicos aplazan su huelga por las elecciones»…
      if (!antigua && g.ids.length >= 2 && g.ids.length <= 8) {
        let parecidos = 0;
        for (const id of g.ids) if (pareceA(a, porIdA.get(id))) parecidos++;
        if (parecidos * 2 < g.ids.length) return 0;
      }
      return score;
    };
    let mejor: Grupo | null = null, mejorScore = 0;
    for (const g of candidatos) {
      if (!antigua && t - g.ultimo > VIVA) continue; // historia apagada
      if (g.id && vetos.has(a.id + "-" + g.id)) continue; // sacado a mano de esa historia: no vuelve
      const s = parecido(g);
      if (s > mejorScore) { mejor = g; mejorScore = s; }
    }
    // Lo que el titular trae de nuevo: palabras poco frecuentes (nombres, datos) que la historia no tenía.
    // Si trae dos o más, es otro hecho («Anne Carson gana el Nobel» frente a «los favoritos al Nobel»):
    // no entra en la historia vieja, sino en una nueva que queda enlazada a ella.
    // Solo se mira cuando la historia ya lleva 6 horas abierta: en las primeras horas, cada medio cuenta
    // el mismo hecho con palabras y detalles distintos, y separarlos partiría la noticia en trozos.
    // Y si el titular llega más de 24 horas después del primero de la historia, también va a una historia nueva enlazada:
    // al día siguiente suele ser otra fase del hecho (se anuncia una entrevista; al otro día se emite) y, si entrara,
    // la historia vieja seguiría con el título del principio («será entrevistado»). Es la misma regla que usa verificar.
    if (!antigua && mejor && t - mejor.primero > 6 * 3600e3) {
      const novedad = a.palabras.filter((w: string) => peso(w) >= RARA && !mejor!.palabras.has(w)).length;
      if (novedad >= 2 || t - mejor.primero > DIA) {
        const viejo = mejor;
        let alt: Grupo | null = null, altScore = 0;
        // ¿Hay ya una historia joven (menos de 6 horas) o una que salió de esta con la misma novedad?
        for (const g of candidatos) if (g !== viejo && t - g.ultimo <= VIVA && (g.padre === viejo || t - g.primero <= 6 * 3600e3)) { const s = parecido(g); if (s > altScore) { alt = g; altScore = s; } }
        if (alt) { alt.padre ??= viejo; mejor = alt; }
        else { mejor = grupoNuevo(viejo); grupos.set("n" + a.id, mejor); nuevos++; }
        deDonde.set(a.id, viejo); separados++;
      }
    }
    if (!mejor) { mejor = grupoNuevo(); grupos.set("n" + a.id, mejor); nuevos++; }
    anadir(mejor, a);
  }

  const porId = new Map(arts.map((a) => [a.id, a]));
  // Una historia grande no absorbe en la fusión a una pequeña que trae su propio hecho: si la pequeña tiene 2 o más
  // palabras clave poco frecuentes que la grande no tiene en su núcleo (un nombre, un lugar, un dato: «Bruselas»,
  // «Copa», «Báñez»), es otra noticia del mismo tema, no la misma noticia. Es la misma regla de «novedad» que se aplica
  // a cada titular suelto. Solo cuando una es mucho mayor (20 titulares o más y 4 veces la otra): entre historias
  // parecidas de tamaño, la regla de núcleo común basta.
  const tragaOtroHecho = (A: Grupo, B: Grupo, nA: Set<string>, nB: Set<string>) => {
    const [g, p, ng, np] = A.ids.length >= B.ids.length ? [A, B, nA, nB] : [B, A, nB, nA];
    if (g.ids.length < 20 || g.ids.length < 4 * p.ids.length) return false;
    let novedad = 0;
    for (const w of np) if (peso(w) >= RARA && !ng.has(w)) novedad++;
    return novedad >= 2;
  };
  // ?fase=simular: agrupa desde cero en memoria, sin guardar nada, y devuelve un informe para revisar el resultado
  if (simular) {
    const buscar = (new URL(req.url).searchParams.get("buscar") ?? "").split(",").filter(Boolean);
    const hora = (n: number) => new Date(n).toLocaleString("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    // Misma fusión que el paso 3b, hecha en memoria
    const vivos = [...grupos.values()].filter((g) => g.medios.size >= 2).sort((x, y) => y.ids.length - x.ids.length);
    const nuc = new Map(vivos.map((g) => [g, new Set([...g.palabras.entries()].filter(([, c]) => c >= Math.max(1, Math.ceil(g.ids.length * 0.25))).map(([w]) => w))]));
    const sum = (g: Grupo) => [...nuc.get(g)!].reduce((s, w) => s + peso(w), 0);
    const fuera = new Set<Grupo>(); let fus = 0;
    for (let i = 0; i < vivos.length; i++) {
      const A = vivos[i]; if (fuera.has(A)) continue;
      for (let j = i + 1; j < vivos.length; j++) {
        const B = vivos[j]; if (fuera.has(B)) continue;
        if (!antigua && (Math.abs(A.ultimo - B.ultimo) > VIVA || Math.abs(A.primero - B.primero) > DIA || A.padre === B || B.padre === A)) continue;
        let comun = 0, n = 0, raras = 0;
        for (const w of nuc.get(A)!) if (nuc.get(B)!.has(w)) { comun += peso(w); n++; if (peso(w) >= RARA) raras++; }
        if (n >= 3 && raras >= 2 && comun / (Math.min(sum(A), sum(B)) || 1) >= 0.45 && (antigua || !tragaOtroHecho(A, B, nuc.get(A)!, nuc.get(B)!))) {
          A.ids.push(...B.ids); B.medios.forEach((m) => A.medios.add(m)); A.primero = Math.min(A.primero, B.primero); A.ultimo = Math.max(A.ultimo, B.ultimo);
          fuera.add(B); fus++;
        }
      }
    }
    const validos = vivos.filter((g) => !fuera.has(g));
    const ficha = (g: Grupo) => ({ titulos: g.ids.slice(0, 4).map((id) => porId.get(id)!.titulo).concat(g.ids.length > 4 ? [`… y ${g.ids.length - 4} más`] : []),
      medios: g.medios.size, desde: hora(g.primero), hasta: hora(g.ultimo), antes: g.padre ? porId.get(g.padre.ids[0])!.titulo : null });
    const informe2: Record<string, unknown> = { historias: validos.length, separados, fusiones: fus, abiertas_mas_de_12h: validos.filter((g) => g.ultimo - g.primero > VIVA).length };
    for (const b of buscar) { const k = palabras(b)[0]; informe2[b] = validos.filter((g) => g.palabras.has(k)).sort((x, y) => x.primero - y.primero).map(ficha); }
    return new Response(JSON.stringify(informe2, null, 1), { headers: { "Content-Type": "application/json" } });
  }

  // 3. Guardar: crear historias nuevas con 2+ medios y asignar artículos
  let asignados = 0, devueltos = 0;
  // Noticias con el título elegido por la IA o a mano (11/11): al entrarles titulares nuevos no se les recalcula el título
  const { data: conTituloFijo } = await db.from("historias").select("id").not("titulo_fijo", "is", null).gte("actualizada", new Date(Date.now() - 4 * 864e5).toISOString()).limit(5000);
  const tituloFijo = new Set((conTituloFijo ?? []).map((x) => x.id));
  const devolver = new Map<number, number[]>();
  for (const g of grupos.values()) {
    const pendientes = g.ids.filter((id) => !porId.get(id)!.historia_id);
    if (!pendientes.length) continue;
    if (g.id === null && g.medios.size < 2) {
      // Espera a que otro medio la cuente. Si era una «novedad» que nadie más ha contado en 2 horas,
      // no era un hecho nuevo sino un detalle: vuelve a la historia de la que salió.
      for (const id of pendientes) {
        const v = deDonde.get(id);
        if (v?.id && Date.now() - +new Date(porId.get(id)!.publicado) > 2 * 3600e3) {
          const l = devolver.get(v.id) ?? []; l.push(id); devolver.set(v.id, l);
        }
      }
      continue;
    }
    // Titular: el que mejor resume lo que cuentan todos (el que más palabras clave del grupo contiene);
    // si hay empate, el del medio más cercano al centro y, después, el más antiguo.
    const minimoG = Math.max(1, Math.ceil(g.ids.length * 0.25));
    const cubre = (a: any) => Math.round(10 * a.palabras.reduce((s: number, w: string) => s + ((g.palabras.get(w) ?? 0) >= minimoG ? peso(w) : 0), 0)
      / (a.palabras.reduce((s: number, w: string) => s + peso(w), 0) || 1) * Math.min(1, a.palabras.length / 5));
    const lista = g.ids.map((id) => porId.get(id)!).sort((x, y) => cubre(y) - cubre(x) ||
      Math.abs(orient.get(x.medio_id) ?? 0) - Math.abs(orient.get(y.medio_id) ?? 0) || +new Date(x.publicado) - +new Date(y.publicado));
    const ref = lista[0];
    const top = [...g.palabras.entries()].sort((x, y) => y[1] - x[1]).slice(0, 40).map((e) => e[0]);
    if (g.id === null) {
      const { data } = await db.from("historias").insert({ titulo: ref.titulo, resumen: ref.resumen, palabras: top, anterior: g.padre?.id ?? null }).select("id").single();
      g.id = data!.id;
    } else {
      await db.from("historias").update({ ...(tituloFijo.has(g.id) ? {} : { titulo: ref.titulo, resumen: ref.resumen }), palabras: top, actualizada: new Date().toISOString() }).eq("id", g.id);
    }
    // ia_revisado vuelve a vacío: verificar mira cada titular que entra en una noticia, también uno viejo que la IA sacó
    // de otra noticia y ahora se agrupa aquí (5/11: «Irán celebra la derrota de Trump» acabó en la noticia de Vance)
    await db.from("articulos").update({ historia_id: g.id, ia_revisado: null }).in("id", pendientes);
    asignados += pendientes.length;
  }
  for (const [hid, ids] of devolver) {
    await db.from("articulos").update({ historia_id: hid, ia_revisado: null }).in("id", ids);
    await db.from("historias").update({ actualizada: new Date().toISOString() }).eq("id", hid);
    devueltos += ids.length;
  }

  // 3b. Fusionar historias duplicadas (el mismo hecho contado con palabras distintas)
  const conId = [...grupos.values()].filter((g) => g.id !== null);
  // Parecido = peso de las palabras compartidas / peso de la historia con menos palabras
  const nucleo = (g: Grupo) => [...g.palabras.entries()].filter(([, c]) => c >= Math.max(1, Math.ceil(g.ids.length * 0.25))).map(([w]) => w);
  const nucleos = new Map(conId.map((g) => [g, new Set(nucleo(g))]));
  const suma = (g: Grupo) => [...nucleos.get(g)!].reduce((s, w) => s + peso(w), 0);
  const absorbido = new Set<Grupo>();
  let fusiones = 0;
  // Historias que se separaron a propósito (una continúa a la otra): nunca se vuelven a juntar
  const { data: enlaces } = await db.from("historias").select("id, anterior").not("anterior", "is", null).gte("actualizada", desdeISO);
  const separadas = new Set((enlaces ?? []).map((e: any) => e.id + "-" + e.anterior));
  for (const g of conId) if (g.padre?.id) separadas.add(g.id + "-" + g.padre.id);
  const hermanas = (x: Grupo, y: Grupo) => separadas.has(x.id + "-" + y.id) || separadas.has(y.id + "-" + x.id);
  // Pares que la IA de verificar ya ha mirado y dice que NO son el mismo hecho («relacionada» o «distinta»): no se juntan aquí.
  // Antes esta fase los juntaba igual (p. ej. «Bruselas advirtió en 2023 de la obsolescencia de la línea Madrid-Sevilla»
  // acabó dentro de la noticia del accidente de Urda aunque la IA había dicho «distinta»).
  const noJuntar = new Set<string>();
  {
    const ids = conId.map((g) => g.id!);
    for (let i = 0; i < ids.length; i += 150) {
      const { data } = await db.from("historias_pares").select("a, b, resultado").in("a", ids.slice(i, i + 150)).neq("resultado", "misma");
      for (const p of data ?? []) { noJuntar.add(p.a + "-" + p.b); noJuntar.add(p.b + "-" + p.a); }
    }
  }
  conId.sort((x, y) => y.ids.length - x.ids.length);
  for (let i = 0; i < conId.length; i++) {
    const A = conId[i]; if (absorbido.has(A)) continue;
    for (let j = i + 1; j < conId.length; j++) {
      const B = conId[j]; if (absorbido.has(B)) continue;
      // Solo se juntan historias vivas a la vez (menos de 12 horas entre sus últimos titulares) y que no se separaron a propósito
      // ni las que empezaron con más de 24 horas de diferencia (anuncio de un día y hecho del siguiente)
      if (Math.abs(A.ultimo - B.ultimo) > VIVA || Math.abs(A.primero - B.primero) > DIA || hermanas(A, B) || noJuntar.has(A.id + "-" + B.id)) continue;
      // Solo se fusionan si comparten casi todo su núcleo (al menos 3 palabras clave y el 45 % de su peso)
      let comun = 0, n = 0, raras = 0;
      for (const w of nucleos.get(A)!) if (nucleos.get(B)!.has(w)) { comun += peso(w); n++; if (peso(w) >= RARA) raras++; }
      if (n >= 3 && raras >= 2 && comun / (Math.min(suma(A), suma(B)) || 1) >= 0.45 && !tragaOtroHecho(A, B, nucleos.get(A)!, nucleos.get(B)!)) {
        await db.from("articulos").update({ historia_id: A.id }).eq("historia_id", B.id);
        await db.from("historias").delete().eq("id", B.id);
        absorbido.add(B); fusiones++; // A no amplía sus palabras: así no se encadenan fusiones
      }
    }
  }
  // 3c. Comprobación de puntos ciegos: antes de decir que un lado no cuenta una historia, se buscan titulares de ese lado
  // que hablen de lo mismo aunque hayan quedado en otra historia o sueltos (otro enfoque, otras palabras).
  // Se exige compartir al menos 3 palabras clave de la historia, 2 de ellas poco frecuentes, y estar a menos de 12 horas.
  const lado = (o: number) => (o < 0 ? "izq" : o > 0 ? "der" : "cen");
  const medioDe = new Map((medios ?? []).map((m) => [m.id, m]));
  const delLado: Record<string, any[]> = { izq: [], der: [] };
  for (const a of recientes) { const l = lado(orient.get(a.medio_id) ?? 0); if (l !== "cen" && a.palabras?.length >= 2) delLado[l].push(a); }
  const tambien: { id: number; tambien: unknown[] }[] = [];
  for (const g of conId) {
    if (absorbido.has(g) || Date.now() - g.ultimo > 36 * 3600e3) continue;
    // Lados «casi ausentes»: menos del 10 % de los medios de la historia (la misma regla que el punto ciego)
    const cuenta: Record<string, number> = { izq: 0, cen: 0, der: 0 };
    for (const m of g.medios) cuenta[lado(orient.get(m) ?? 0)]++;
    const lados = new Set(["izq", "der"].filter((l) => cuenta[l] >= 0.1 * g.medios.size));
    const nuc = nucleos.get(g)!, propios = new Set(g.ids), encontrados: any[] = [], yaMedio = new Set<number>();
    for (const L of ["izq", "der"]) {
      if (lados.has(L)) continue;
      for (const a of delLado[L]) {
        const t = +new Date(a.publicado);
        if (propios.has(a.id) || g.medios.has(a.medio_id) || yaMedio.has(a.medio_id) || t < g.primero - VIVA || t > g.ultimo + VIVA) continue;
        let n = 0, raras = 0;
        for (const w of a.palabras) if (nuc.has(w)) { n++; if (peso(w) >= RARA) raras++; }
        if (n >= 3 && raras >= 2) {
          const m = medioDe.get(a.medio_id);
          encontrados.push({ medio: m?.nombre, orientacion: m?.orientacion, titulo: a.titulo, url: a.url, publicado: a.publicado });
          yaMedio.add(a.medio_id);
        }
      }
    }
    tambien.push({ id: g.id!, tambien: encontrados });
  }
  if (tambien.length) await db.rpc("poner_tambien", { datos: tambien });

  // Los directos y los temas que no son asuntos públicos (deportes, sorteos…) que se colaron antes salen de las historias
  const directos = recientes.filter((a) => (esDirecto(a.titulo) || esLigera(a.titulo, a.url) || a.palabras.length < 3) && a.historia_id).map((a) => a.id);
  if (directos.length) await db.from("articulos").update({ historia_id: null }).in("id", directos);

  // 4. Limpieza: borrar lo de hace más de 14 días
  const viejo = new Date(Date.now() - 14 * 864e5).toISOString();
  await db.from("articulos").delete().lt("publicado", viejo);
  await db.from("historias").delete().lt("actualizada", viejo);

  return new Response(JSON.stringify({ medios: informe, articulos_recientes: arts.length, grupos_nuevos: nuevos, asignados, separados, devueltos, fusiones }, null, 1),
    { headers: { "Content-Type": "application/json" } });
});
