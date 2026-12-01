// Vista Plena — verificar: una IA barata decide si cada titular nuevo (y cada dudoso) cuenta el mismo hecho que su noticia.
//
// La revisión por palabras (recoger?fase=depurar&marcar=1, cada hora) deja en «historias_dudosas» los titulares que
// quizá no encajan. Esta función le pregunta a un modelo de lenguaje, noticia a noticia: «¿estos titulares cuentan el
// mismo hecho que estos otros?». La IA solo contesta «mismo» u «otro»: nunca escribe nada que se publique.
//
//   ajustes.ia_modelo              modelo de Google Gemini (por defecto gemini-3.1-flash-lite)
//   ajustes.ia_auto                'true' = si dice «otro», el titular sale de la noticia (y no vuelve);
//                                  'false' = solo apunta su respuesta y la gestión la muestra (periodo de prueba)
//   ajustes.ia_tope_llamadas_dia   tope de consultas al día (para que un fallo no dispare el gasto)
//   Secreto GEMINI_API_KEY         clave de Google AI Studio. Sin ella la función no hace nada.
//   Tabla ia_uso                   consultas y tokens de cada día (para saber lo que cuesta)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CLAVE = Deno.env.get("GEMINI_API_KEY") ?? "";

// Solo las tareas programadas pueden ejecutar esta función (cabecera x-interna con la clave interna)
async function esInterna(req: Request): Promise<boolean> {
  const v = req.headers.get("x-interna") ?? "";
  if (!v) return false;
  const h = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  const { data } = await db.from("ajustes").select("valor").eq("nombre", "clave_interna_sha256").maybeSingle();
  return !!data?.valor && data.valor === h;
}
const json = (d: unknown, status = 200) => new Response(JSON.stringify(d, null, 1), { status, headers: { "Content-Type": "application/json" } });
const ajuste = async (n: string) => (await db.from("ajustes").select("valor").eq("nombre", n).maybeSingle()).data?.valor ?? null;

const INSTRUCCIONES = `Eres el verificador de un agregador de noticias. Te doy los titulares que definen una noticia (un hecho concreto) y unos titulares candidatos, marcados con letras.
Para cada candidato decide:
- "mismo": informa del MISMO hecho concreto (el mismo suceso, anuncio, decisión o dato), aunque lo cuente con otro enfoque, con detalles del momento («así ha sido el anuncio», el vídeo, el discurso íntegro) o con cifras actualizadas (más muertos, otro recuento): una cifra distinta no hace que sea otro hecho.
- "otro": informa de un hecho distinto, aunque comparta tema, lugar, personas o palabras. Son "otro":
  · otra huelga, otro partido, otra sentencia u otro día;
  · la reacción de OTRA persona, partido o país al hecho («Sánchez despide a Puente tras su dimisión», «Rufián: "Has sido un gran ministro"», «Irán celebra la derrota de Trump»);
  · una consecuencia distinta del hecho («La Bolsa sube tras la victoria demócrata», «El petróleo cae tras las palabras de Vance»);
  · lo que se publicó ANTES de que ocurriera el hecho: previas, encuestas, guías o «qué se juega» («Trump se juega el Congreso» no es «Los demócratas ganan la Cámara»).
- "opinion": es una columna, un editorial, un análisis general, un perfil o una cronología de la persona («Óscar Puente, el político que aspiraba a suceder a Sánchez», «Los momentos clave de Puente como ministro»), no la información de ese hecho concreto.
Cada titular lleva entre corchetes cuándo se publicó: un candidato publicado antes que el hecho no puede contarlo (es "otro").
Responde solo con JSON, una clave por letra: {"A":"mismo","B":"otro","C":"opinion"}.`;
// Fecha corta en hora de Madrid, para que la IA vea si un titular es de otro día («14 oct 21:05»)
const cuando = (iso: string) => new Date(iso).toLocaleString("es-ES", { timeZone: "Europe/Madrid", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// Llamada genérica a Gemini: devuelve el JSON que conteste
// La versión gratuita de Gemini admite unas 15 consultas por minuto: se deja al menos 4,2 s entre una y otra
let ultimaLlamada = 0;
async function gemini(modelo: string, sistema: string, texto: string): Promise<Record<string, string>> {
  const espera = ultimaLlamada + 4200 - Date.now();
  if (espera > 0) await new Promise((ok) => setTimeout(ok, espera));
  ultimaLlamada = Date.now();
  const config: Record<string, unknown> = { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 600 };
  // Que no «piense» antes de contestar: no hace falta para estas preguntas y se cobraría
  if (modelo.startsWith("gemini-2.5")) config.thinkingConfig = { thinkingBudget: 0 };
  else if (modelo.startsWith("gemini-3")) config.thinkingConfig = { thinkingLevel: "minimal" };
  const llamada = (cfg: Record<string, unknown>) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
    method: "POST", headers: { "x-goog-api-key": CLAVE, "Content-Type": "application/json" }, signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ systemInstruction: { parts: [{ text: sistema }] }, contents: [{ role: "user", parts: [{ text: texto }] }], generationConfig: cfg }),
  });
  let r = await llamada(config);
  // Gemini a veces responde 503 («mucha demanda»): se reintenta una vez
  if (r.status === 503) { await new Promise((ok) => setTimeout(ok, 3000)); r = await llamada(config); }
  // Si el modelo no admite ese ajuste de «pensar», se repite sin él
  if (r.status === 400 && config.thinkingConfig) { const { thinkingConfig: _, ...sin } = config; r = await llamada(sin); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gemini respondió ${r.status}: ${JSON.stringify(d).slice(0, 300)}`);
  const u = d.usageMetadata ?? {};
  await db.rpc("sumar_ia_uso", { e: u.promptTokenCount ?? 0, s: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) });
  try { return JSON.parse(d.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") || "{}"); } catch { return {}; }
}

// referencia y candidatos: «[14 oct 21:05] titular». Respuestas: «mismo», «otro», «opinion» o «error» (sin respuesta válida)
async function preguntar(modelo: string, referencia: string[], candidatos: string[]) {
  const letras = candidatos.map((_, i) => String.fromCharCode(65 + i));
  const texto = `Titulares de la noticia:\n${referencia.map((t) => `- ${t}`).join("\n")}\n\nCandidatos:\n${candidatos.map((t, i) => `${letras[i]}) ${t}`).join("\n")}`;
  const salida = await gemini(modelo, INSTRUCCIONES, texto);
  return letras.map((l) => (["mismo", "otro", "opinion"].includes(salida[l]) ? salida[l] : "error"));
}

const REPETIDAS = `Eres el editor de un agregador de noticias. Te doy pares de noticias (cada una con su título). Para cada par decide:
- "misma": las dos cuentan exactamente el mismo hecho concreto (el mismo anuncio, suceso, decisión o dato), aunque con distintas palabras o cifras actualizadas.
- "relacionada": una es la reacción a la otra, su consecuencia o su fase siguiente (otra persona u otro partido que opina sobre el hecho, una detención días después de un crimen, el resultado de unas primarias que se anunciaron antes).
- "distinta": cuentan hechos distintos, aunque compartan tema (otro día, otra declaración, otro lugar).
Cada noticia lleva entre corchetes cuándo empezó. Una declaración, un anuncio o una comparecencia de otro día es otro hecho, aunque sea de la misma persona y sobre el mismo asunto.
Una noticia sobre una novedad dentro de un asunto grande (una víctima concreta, una consecuencia, una revelación posterior) no es la misma que la noticia general del asunto.
Ejemplos:
- «Dimite Montse Mínguez por los negocios de su pareja» / «El PP dice que la dimisión de Mínguez le da la razón» → "relacionada" (la segunda es una reacción).
- «Dos detenidos en Irún investigados por terrorismo» / «Detenidos dos radicales en Irún con información sobre armas» → "misma".
- «Investigan como homicidio la muerte de una anciana en Burgos» / «Dos menores detenidos por la muerte de la anciana de Burgos» → "relacionada" (la detención es una fase siguiente).
- [28 oct 16:12] «Sánchez, desde Urda: "Vamos a llegar hasta el final"» / [29 oct 10:12] «Sánchez promete esclarecer hasta el último detalle la tragedia» → "relacionada" (otra comparecencia, otro día).
- «El PP exige a Sánchez consecuencias por la tragedia de Urda» / «El PP se personará en la causa por el accidente de Urda» → "relacionada" (otra decisión posterior).
- «Así se produjo el accidente de trenes en Urda» / «Aplazados los partidos de Copa del Rey por el accidente de Urda» → "relacionada" (una consecuencia).
Si dudas entre "misma" y "relacionada", responde "relacionada".
Responde solo con JSON, una clave por número de par: {"1":"misma","2":"relacionada","3":"distinta"}.`;

// Cuando parece que el raro es el título de la noticia, se le pregunta a la IA cuál de todos los titulares sobra
// y cuál resume mejor el hecho que cuenta la mayoría (11/11: con números, para poder pasar más de 26 titulares)
const SOBRA = `Eres el verificador de un agregador de noticias. Te doy los titulares de una noticia, numerados y con su fecha entre corchetes. Deberían contar un mismo hecho concreto, pero quizá uno cuenta otra cosa.
Responde con JSON: {"sobra":"1","titulo":"3"}
- "sobra": el número del ÚNICO titular que cuenta un hecho distinto del que cuentan los demás; "ninguno" si todos cuentan el mismo hecho; "varios" si hay más de uno que sobra o no está claro.
- "titulo": el número del titular que mejor resume el hecho que cuenta la mayoría: informativo, concreto y sin opinión (nunca el que sobra).`;

const TIPO = `Eres el editor de una web que compara cómo cuentan los medios los asuntos públicos (política, economía, trabajo, vivienda, sanidad, educación, justicia, sociedad, internacional, ciencia, medio ambiente, catástrofes y sucesos graves con relevancia pública).
Para cada noticia (por su título) decide:
- "publica": es un asunto público de ese tipo.
- "ligera": es deporte, famosos o prensa del corazón, cine, series, música o espectáculos, ocio y planes, horarios o festivos o compras, sorteos, previsión del tiempo corriente, curiosidades, o un suceso sin dimensión pública (un accidente aislado, una detención de un famoso). Si una de estas noticias tiene dimensión política o pública clara (una ley, una decisión de gobierno, un juicio, dinero público), es "publica".
Responde solo con JSON, una clave por número: {"1":"publica","2":"ligera"}.`;

// Solo una noticia política puede tener cobertura desigual (punto ciego), como en Ground News («political undertones»).
// Decidido por Juan el 21/10: un terremoto o los resultados de una empresa no son un punto ciego aunque un lado no los cuente.
// 8/11: además dice si la política es de España o de fuera. Los puntos ciegos de fuera se muestran aparte
// (para un lector español pesa poco que un lado no cuente la dimisión del primer ministro belga).
const POLITICA = `Eres el editor de una web española que señala qué noticias políticas cuenta solo un lado del espectro ideológico.
Para cada noticia (por su título) decide si es política y de dónde:
- "espana": política que toca el poder público en España o un debate político español: Gobierno, Cortes, comunidades autónomas y ayuntamientos, partidos y elecciones españolas, leyes y decretos, tribunales en casos con dimensión política (cargos públicos, partidos, leyes), políticas públicas (vivienda, impuestos, inmigración, sanidad o educación públicas, energía, clima), conflictos sociales organizados (huelgas, protestas, sindicatos y patronal frente al Gobierno). También la política de otro país o de la UE cuando España o un político español es protagonista (relaciones de España con Marruecos, una decisión de Bruselas sobre España, Sánchez en una cumbre).
- "fuera": política de otro país o internacional sin papel directo de España: gobiernos, elecciones y partidos extranjeros, guerras y conflictos, organismos internacionales.
- "no": empresas y mercados sin una decisión pública de por medio, sucesos y crímenes sin cargo público ni debate político, catástrofes naturales, ciencia, salud o cultura sin una decisión pública, tecnología, consumo.
Ante la duda entre política y no política, "no". Ante la duda entre "espana" y "fuera", "espana".
Responde solo con JSON, una clave por número: {"1":"espana","2":"fuera","3":"no"}.`;

Deno.serve(async (req) => {
  if (!(await esInterna(req))) return json({ error: "Solo para tareas internas" }, 401);
  if (!CLAVE) return json({ ok: true, hecho: 0, motivo: "Falta el secreto GEMINI_API_KEY" });
  const modelo = (await ajuste("ia_modelo")) || "gemini-3.1-flash-lite";
  const auto = (await ajuste("ia_auto")) === "true";
  const tope = Number(await ajuste("ia_tope_llamadas_dia")) || 300;
  const { data: uso } = await db.from("ia_uso").select("llamadas").eq("dia", new Date().toISOString().slice(0, 10)).maybeSingle();
  let quedan = tope - (uso?.llamadas ?? 0);
  if (quedan <= 0) return json({ ok: true, hecho: 0, motivo: `Tope diario alcanzado (${tope} consultas)` });

  // Qué revisar, noticia a noticia:
  //  - los titulares dudosos (marcados por la revisión por palabras) sin respuesta de la IA ni decisión humana;
  //  - los titulares que han entrado en una noticia de 4 o más y la IA aún no ha mirado (articulos.ia_revisado).
  // Revisión completa de noticias concretas (5/11): ?rehacer=11057,11138 o ?rehacer=top (las 15 más contadas de 48 h con 10+ medios).
  // Con &reset=1 se vuelven a preguntar todos sus titulares, también los ya revisados; sin reset, sigue con los que falten
  // (cada llamada hace los que le da tiempo). La referencia es el título y los titulares que más se le parecen, no los primeros.
  const url = new URL(req.url);
  let rehacer: number[] = [];
  const pr = url.searchParams.get("rehacer");
  if (pr === "top") {
    const { data: t } = await db.from("portada_m").select("id").gte("voces", 10).gt("actualizada", new Date(Date.now() - 2 * 864e5).toISOString()).order("peso", { ascending: false }).limit(15);
    rehacer = (t ?? []).map((x) => x.id);
  } else if (pr) rehacer = pr.split(",").map(Number).filter(Boolean);
  if (rehacer.length && url.searchParams.get("reset") === "1") await db.from("articulos").update({ ia_revisado: null }).in("historia_id", rehacer);
  const desde = new Date(Date.now() - 3 * 864e5).toISOString();
  const { data: ds } = await db.from("historias_dudosas").select("articulo_id, historia_id").is("ia", null).is("decision", null).gt("creado", desde).limit(1000);
  const { data: nuevos } = await db.from("articulos").select("id, historia_id").is("ia_revisado", null).not("historia_id", "is", null).gt("publicado", new Date(Date.now() - 2 * 864e5).toISOString()).limit(3000); // 48 h, la misma ventana con la que agrupa recoger
  const porH = new Map<number, Set<number>>();
  if (rehacer.length) {
    const { data: pendR } = await db.from("articulos").select("id, historia_id").is("ia_revisado", null).in("historia_id", rehacer).limit(3000);
    for (const x of pendR ?? []) { if (!porH.has(x.historia_id)) porH.set(x.historia_id, new Set()); porH.get(x.historia_id)!.add(x.id); }
  }
  for (const d of [...(ds ?? []).map((x) => ({ id: x.articulo_id, h: x.historia_id })), ...(nuevos ?? []).map((x) => ({ id: x.id, h: x.historia_id }))]) {
    if (!porH.has(d.h)) porH.set(d.h, new Set());
    porH.get(d.h)!.add(d.id);
  }
  const dudosoSet = new Set((ds ?? []).map((x) => x.articulo_id));
  const informe: any[] = [];
  let sacados = 0, revisados = 0;
  const inicio = Date.now();
  for (const [hid, pend] of porH) {
    if (quedan <= 0 || Date.now() - inicio > (rehacer.length ? 110e3 : 60e3)) break; // lo que no dé tiempo, en la siguiente hora
    const { data: h } = await db.from("historias").select("titulo, titulo_fijo").eq("id", hid).maybeSingle();
    const { data: arts } = await db.from("articulos").select("id, titulo, resumen, medio_id, ia_revisado, publicado").eq("historia_id", hid).order("publicado").limit(300);
    if (!h || !arts?.length) continue;
    const marcarVistos = async (ids: number[]) => { if (ids.length) await db.from("articulos").update({ ia_revisado: true }).in("id", ids); };
    // Noticias de 1 o 2 titulares: no se pregunta
    if (arts.length < 3) { await marcarVistos(arts.filter((a) => pend.has(a.id) && !dudosoSet.has(a.id)).map((a) => a.id)); continue; }
    const enDuda = (a: any) => pend.has(a.id);
    const conFecha = (a: any) => `[${cuando(a.publicado)}] ${a.titulo}`;
    // El título de la noticia lleva la fecha del titular del que sale (o la del primero)
    const delTitulo = arts.find((a) => a.titulo === h.titulo) ?? arts[0];
    const ref = [conFecha({ ...delTitulo, titulo: h.titulo })], refIds: number[] = [];
    if (arts.length === 3) {
      // Noticia de 3 titulares: la referencia es solo el título, y se pregunta por los otros dos
      if (delTitulo.titulo === h.titulo) refIds.push(delTitulo.id);
    } else {
      // Referencia: el título de la noticia y hasta 5 titulares ya revisados (o, en una noticia nueva, los primeros), de medios distintos
      let base = arts.filter((a) => !enDuda(a) && a.ia_revisado);
      if (rehacer.includes(hid)) {
        // Revisión completa: los titulares que más palabras comparten con el título (así una previa antigua no define el hecho)
        const pal = (t: string) => new Set(String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4));
        const pt = pal(h.titulo);
        const nota = (a: any) => [...pal(a.titulo)].filter((w) => pt.has(w)).length;
        base = arts.filter((a) => a.titulo !== h.titulo).sort((x, y) => nota(y) - nota(x)).slice(0, 12);
      } else if (base.length < 2) base = arts.filter((a) => !dudosoSet.has(a.id)).slice(0, 3); // noticia nueva: los primeros titulares definen el hecho
      const vistos = new Set<number>();
      for (const a of base) if (!vistos.has(a.medio_id) && a.titulo !== h.titulo && ref.length < 6) { ref.push(conFecha(a)); refIds.push(a.id); vistos.add(a.medio_id); }
      if (ref.length < 3) continue;
    }
    await marcarVistos(refIds.filter((id) => pend.has(id) && !dudosoSet.has(id)));
    const cola = arts.filter((a) => enDuda(a) && !refIds.includes(a.id));
    if (!cola.length) continue;
    // Primero se pregunta por todos; después se decide (hace falta ver todas las respuestas para saber si falla el título)
    const resultados: { a: any; r: string }[] = [];
    for (let i = 0; i < cola.length && quedan > 0; i += 12) {
      const cand = cola.slice(i, i + 12);
      quedan--;
      let res: string[];
      try { res = await preguntar(modelo, ref, cand.map(conFecha)); }
      catch (e) { informe.push({ historia: hid, error: String(e).slice(0, 200) }); quedan = 0; break; }
      cand.forEach((a, j) => resultados.push({ a, r: res[j] }));
    }
    // ¿Es el título el que no encaja? Si la IA dice que la mitad o más de los demás titulares de la noticia (y al menos 2)
    // cuentan otra cosa, lo más probable es que el raro sea el titular que da el título («Burnham recibe a Zelenski» en una
    // noticia sobre la cumbre de la UE). Entonces esos titulares no se sacan: se hace la segunda pregunta (abajo) y, si
    // tampoco queda claro, quedan en la gestión para decidirlo a mano.
    const nFuera = resultados.filter((x) => x.r === "otro" || x.r === "opinion").length;
    // En la revisión completa (?rehacer) el título se da por bueno: la referencia sale de él, y en una noticia muy mezclada
    // es normal que la mitad de los titulares sobren (pasó con «Dimite Óscar Puente», con decenas de reacciones dentro).
    // 11/11: tampoco se duda de un título que ya eligió la IA (o una persona): titulo_fijo. Si no, se pasaría el día cambiándolo.
    let tituloRaro = !rehacer.includes(hid) && !h.titulo_fijo && nFuera >= 2 && nFuera * 2 >= arts.length - 1;
    // Segunda pregunta: con todos los titulares delante, ¿cuál sobra y cuál resume mejor el hecho?
    //  - Si elige como mejor otro titular, ese pasa a ser el título (y queda fijo). Si además señala como sobrante el del
    //    título, ese sale. Las respuestas de la primera pregunta no cuentan (se dieron frente al título equivocado): los
    //    titulares que parecían de otro hecho se vuelven a preguntar en la siguiente pasada, ya con el título nuevo.
    //  - Si elige el título actual, el título está bien: se fija y los que dijo «otro» salen como cualquier otro titular.
    //  - Si no contesta algo claro, queda en la gestión, como antes.
    // 11/11: antes solo se resolvía si señalaba justo el del título y con 26 titulares o menos; casi nunca pasaba.
    let resuelto = false;
    if (tituloRaro && auto && quedan > 0) {
      quedan--;
      try {
        // Hasta 60 titulares: si hay más, una muestra repartida en el tiempo, siempre con el del título
        let lista = arts;
        if (arts.length > 60) {
          const paso = (arts.length - 1) / 59;
          lista = Array.from({ length: 60 }, (_, k) => arts[Math.round(k * paso)]);
          if (!lista.includes(delTitulo)) lista[0] = delTitulo;
        }
        const sal = await gemini(modelo, SOBRA, lista.map((a, i) => `${i + 1}) ${conFecha(a)}`).join("\n"));
        const iS = Number(sal.sobra) - 1, iT = Number(sal.titulo) - 1;
        const nuevo = Number.isInteger(iT) ? lista[iT] : undefined;
        const ahora = new Date().toISOString();
        if (nuevo && iT !== iS && nuevo.titulo !== h.titulo) {
          const sobraElDelTitulo = Number.isInteger(iS) && lista[iS]?.id === delTitulo.id && delTitulo.titulo === h.titulo;
          if (sobraElDelTitulo) {
            await db.from("articulos").update({ historia_id: null, ia_revisado: true }).eq("id", delTitulo.id).eq("historia_id", hid);
            await db.from("historia_vetos").upsert({ articulo_id: delTitulo.id, historia_id: hid }, { onConflict: "articulo_id,historia_id", ignoreDuplicates: true });
            await db.from("historias_dudosas").upsert({ articulo_id: delTitulo.id, historia_id: hid, motivo: "era el título de la noticia y contaba otro hecho", ia: "otro", ia_modelo: modelo, ia_fecha: ahora, decision: "sacar", decidio: "ia" }, { onConflict: "articulo_id" });
            sacados++;
          }
          await db.from("historias").update({ titulo: nuevo.titulo, resumen: nuevo.resumen ?? null, titulo_fijo: ahora }).eq("id", hid);
          resuelto = true;
          informe.push({ historia: hid, titulo_cambiado: `${h.titulo}  →  ${nuevo.titulo}`, ...(sobraElDelTitulo ? { sale_el_del_titulo: true } : {}) });
        } else if (nuevo && nuevo.titulo === h.titulo) {
          await db.from("historias").update({ titulo_fijo: ahora }).eq("id", hid);
          tituloRaro = false;
          informe.push({ historia: hid, titulo_confirmado: h.titulo });
        }
      } catch (e) { informe.push({ historia: hid, error: String(e).slice(0, 200) }); }
    }
    for (const { a, r } of resultados) {
      const otro = r === "otro" || r === "opinion";
      // Si el título ha cambiado, las respuestas se dieron frente a un título equivocado: no cuentan. Los que encajaban
      // quedan como vistos; los que no (y los que estaban en duda) se vuelven a preguntar en la siguiente pasada.
      if (resuelto) { if (!dudosoSet.has(a.id) && !otro && r !== "error") await marcarVistos([a.id]); continue; }
      const ia = r === "opinion" ? "otro" : r;
      const motivo = tituloRaro ? "quizá el que no encaja es el título de la noticia" : r === "opinion" ? "la IA cree que es opinión, no información del hecho" : "la IA cree que cuenta otro hecho";
      revisados++;
      // 11/11: si la IA dice «mismo», la duda se cierra sola (decidio: 'ia'); no llega a la gestión. Salvo si se sospecha
      // del título: entonces encajar con el título no prueba nada.
      const cierra = auto && r === "mismo" && !tituloRaro ? { decision: "bien", decidio: "ia" } : {};
      if (dudosoSet.has(a.id)) await db.from("historias_dudosas").update({ ia, ia_modelo: modelo, ia_fecha: new Date().toISOString(), ...(otro ? { motivo } : {}), ...cierra }).eq("articulo_id", a.id);
      else if (otro) await db.from("historias_dudosas").upsert({ articulo_id: a.id, historia_id: hid, motivo, ia: "otro", ia_modelo: modelo, ia_fecha: new Date().toISOString() }, { onConflict: "articulo_id" });
      if (auto && otro && !tituloRaro) {
        await db.from("articulos").update({ historia_id: null, ia_revisado: true }).eq("id", a.id).eq("historia_id", hid);
        await db.from("historia_vetos").upsert({ articulo_id: a.id, historia_id: hid }, { onConflict: "articulo_id,historia_id", ignoreDuplicates: true });
        await db.from("historias_dudosas").update({ decision: "sacar", decidio: "ia" }).eq("articulo_id", a.id);
        sacados++;
      } else if (r !== "error") await marcarVistos([a.id]);
    }
    if (nFuera && !resuelto) informe.push({ historia: hid, titulo: h.titulo, ...(tituloRaro ? { aviso: "quizá falla el título: no se ha sacado nada" } : {}), respuestas: resultados.filter((x) => x.r === "otro" || x.r === "opinion").map((x) => `${x.r} · ${x.a.titulo}`) });
  }
  // Fase 2: noticias repetidas (dos noticias del mismo hecho que no se juntaron). Se juntan en la que tiene más medios.
  // No se juntan noticias creadas con más de 24 horas de diferencia: serían otra fase u otro día (y así no se cuela
  // un titular de hace dos días en una noticia nueva).
  let juntadas = 0, enlazadas = 0;
  const destino = new Map<number, number>(); // noticia que ya se juntó en otra → la otra
  const final = (id: number): number => destino.has(id) ? final(destino.get(id)!) : id;
  const { data: todos } = await db.rpc("pares_parecidos");
  const idsPares = [...new Set((todos ?? []).flatMap((p: any) => [p.a, p.b]))];
  const { data: fechas } = idsPares.length ? await db.from("historias").select("id, creada").in("id", idsPares) : { data: [] as any[] };
  const creada = new Map((fechas ?? []).map((x: any) => [x.id, +new Date(x.creada)]));
  const lejanas = (p: any) => Math.abs((creada.get(p.a) ?? 0) - (creada.get(p.b) ?? 0)) > 864e5;
  for (const p of (todos ?? []).filter(lejanas)) await db.from("historias_pares").upsert({ a: p.a, b: p.b, resultado: "distinta" }, { onConflict: "a,b" });
  const pares = (todos ?? []).filter((p: any) => !lejanas(p));
  for (let i = 0; i < pares.length && quedan > 0 && Date.now() - inicio < 85e3; i += 15) {
    const lote = pares.slice(i, i + 15);
    quedan--;
    let res: Record<string, string>;
    try { res = await gemini(modelo, REPETIDAS, lote.map((p: any, j: number) => `${j + 1}) A: [${cuando(new Date(creada.get(p.a) ?? 0).toISOString())}] ${p.ta}\n   B: [${cuando(new Date(creada.get(p.b) ?? 0).toISOString())}] ${p.tb}`).join("\n")); } catch (e) { informe.push({ error: String(e).slice(0, 200) }); break; }
    for (let j = 0; j < lote.length; j++) {
      const p = lote[j], r = res[String(j + 1)], misma = r === "misma";
      const resultado = misma ? "misma" : r === "relacionada" ? "relacionada" : "distinta";
      await db.from("historias_pares").upsert({ a: p.a, b: p.b, resultado }, { onConflict: "a,b" });
      // Relacionadas (una es la reacción o la fase siguiente de la otra): no se juntan, se enlazan. La más reciente
      // apunta a la anterior (historias.anterior), la noticia muestra el aviso «Novedad» y recoger ya no las junta.
      if (resultado === "relacionada" && auto) {
        const [vieja, nueva] = (creada.get(p.a) ?? 0) <= (creada.get(p.b) ?? 0) ? [p.a, p.b] : [p.b, p.a];
        const { data: n } = await db.from("historias").update({ anterior: vieja }).eq("id", nueva).is("anterior", null).select("id");
        if (n?.length) { enlazadas++; informe.push({ enlazadas: `${p.ta}  ⟶  ${p.tb}` }); }
      }
      if (misma && auto) {
        const [q0, s0] = p.na >= p.nb ? [p.a, p.b] : [p.b, p.a];
        const queda = final(q0), sale = final(s0);
        if (queda === sale) continue;
        destino.set(sale, queda);
        // Los titulares vetados en «queda» no pasan (el disparador respetar_vetos los deja sueltos)
        // Cada titular movido queda apuntado en historias_movimientos (disparador apuntar_movimiento): deshacer_fusion(sale, queda) lo revierte
        await db.from("articulos").update({ historia_id: queda }).eq("historia_id", sale);
        await db.from("historias").update({ actualizada: new Date().toISOString() }).eq("id", queda);
        juntadas++;
        informe.push({ juntadas: `${p.ta}  ⟵  ${p.tb}` });
      }
    }
  }
  // Fase 3: asuntos públicos o noticias ligeras (deportes, famosos, ocio…). Las ligeras no salen en la web.
  let ligeras = 0;
  const { data: vis } = await db.from("portada_m").select("id").gt("actualizada", new Date(Date.now() - 2 * 864e5).toISOString()).limit(1000);
  const { data: sinTipo } = (vis ?? []).length ? await db.from("historias").select("id, titulo").is("ia_tipo", null).in("id", vis!.map((x) => x.id)) : { data: [] as any[] };
  for (let i = 0; i < (sinTipo ?? []).length && quedan > 0 && Date.now() - inicio < 118e3; i += 25) {
    const lote = sinTipo!.slice(i, i + 25);
    quedan--;
    let res: Record<string, string>;
    try { res = await gemini(modelo, TIPO, lote.map((h: any, j: number) => `${j + 1}) ${h.titulo}`).join("\n")); } catch (e) { informe.push({ error: String(e).slice(0, 200) }); break; }
    for (let j = 0; j < lote.length; j++) {
      const t = res[String(j + 1)];
      if (t !== "publica" && t !== "ligera") continue;
      await db.from("historias").update({ ia_tipo: t }).eq("id", lote[j].id);
      if (t === "ligera") { ligeras++; informe.push({ ligera: lote[j].titulo }); }
    }
  }
  // Fase 4: ¿es política? Solo las políticas pueden salir como cobertura desigual (ver la vista portada_v2_calculo)
  let politicas = 0;
  // Solo las de 6 medios o más pueden ser cobertura desigual: esas primero (si una crece, entra en la siguiente pasada)
  const { data: vis6 } = await db.from("portada_m").select("id").gte("total", 6).gt("actualizada", new Date(Date.now() - 2 * 864e5).toISOString()).limit(1000);
  const ids6 = (vis6 ?? []).map((x) => x.id);
  const { data: sinPol } = ids6.length ? await db.from("historias").select("id, titulo").is("ia_politica", null).eq("ia_tipo", "publica").in("id", ids6) : { data: [] as any[] };
  // Las políticas de antes del 8/11 no tienen ámbito: se preguntan también, pero su respuesta solo rellena el ámbito
  const { data: sinAmbito } = ids6.length ? await db.from("historias").select("id, titulo").eq("ia_politica", true).is("ia_ambito", null).in("id", ids6) : { data: [] as any[] };
  const porMirar = [...(sinPol ?? []).map((h: any) => ({ ...h, nueva: true })), ...(sinAmbito ?? []).map((h: any) => ({ ...h, nueva: false }))];
  for (let i = 0; i < porMirar.length && quedan > 0 && Date.now() - inicio < 118e3; i += 25) {
    const lote = porMirar.slice(i, i + 25);
    quedan--;
    let res: Record<string, string>;
    try { res = await gemini(modelo, POLITICA, lote.map((h: any, j: number) => `${j + 1}) ${h.titulo}`).join("\n")); } catch (e) { informe.push({ error: String(e).slice(0, 200) }); break; }
    for (let j = 0; j < lote.length; j++) {
      const t = res[String(j + 1)];
      if (t !== "espana" && t !== "fuera" && t !== "no") continue;
      if (lote[j].nueva) {
        await db.from("historias").update({ ia_politica: t !== "no", ia_ambito: t === "no" ? null : t }).eq("id", lote[j].id);
        if (t !== "no") politicas++;
      } else if (t !== "no") {
        await db.from("historias").update({ ia_ambito: t }).eq("id", lote[j].id);
      }
    }
  }
  if (juntadas || ligeras || sacados || enlazadas || politicas) await db.rpc("refrescar_portada");
  return json({ ok: true, modelo, automatico: auto, consultas: informe.length, revisados, sacados, juntadas, enlazadas, ligeras, politicas, detalle: informe.filter((x) => !x.respuestas || x.respuestas.length).slice(0, 60) });
});
