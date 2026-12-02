/**
 * La sal del día: UNA definición, para los dos escritores que hashean una IP.
 *
 * POR QUÉ EXISTE (2-dic-2026). `lib/medicion-agentes.mjs` hasheaba con la sal CRUDA del secreto
 * `MEDICION_SAL_IP`, que es fija y no cambia nunca. Un hash de IP con sal constante no es un
 * contador: es un identificador permanente por persona, estable a través de toda la tabla y de
 * todo el tiempo, y permite reconstruir el historial completo de un visitante. Medido en
 * producción el 2-dic-2026: 394 filas, 25 hashes distintos, y UN hash con 297 filas sobre 225
 * dominios en 4 días. Eso es el historial por persona que la sal fija ya construyó.
 *
 * `lib/q-eventos.mjs` (el embudo de /es/q) ya lo hacía bien: el día va DENTRO de la sal, así dos
 * visitas del mismo día se agrupan y dos de días distintos NO. Pero la derivación estaba escrita
 * ahí dentro, en línea, y el otro escritor no la podía usar. Un contrato que vive en dos
 * artefactos cambia en dos pasos, y el segundo paso es el que no se da: ésta es la única copia.
 *
 * Qué NO hace: no decide el separador ni el largo del hash. El embudo guarda 16 hex y la tabla
 * `mediciones_agentes` exige 64 por su CHECK. Lo único compartido es de dónde sale la sal.
 *
 * El guardia es `scripts/check-sal-rotativa.mjs`, cableado antes de `Deploy Worker`: falla cerrado
 * si cualquiera de los dos escritores vuelve a hashear con la semilla cruda.
 */

/** El día UTC de una marca ISO, o de ahora. La fila y su hash tienen que caer en el MISMO día. */
export const diaDe = (iso) => String(iso ?? new Date().toISOString()).slice(0, 10);

/**
 * La sal de un día a partir de la semilla del secreto. Devuelve null si falta cualquiera de las
 * dos: sin semilla no se escribe el campo, en vez de caer a una sal por defecto, que sería
 * exactamente la sal fija que esto viene a sacar.
 */
export const salDelDia = (semilla, dia = diaDe()) => (semilla && dia ? `${semilla}:${dia}` : null);
