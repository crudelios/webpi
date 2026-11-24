# AUDIT.md — auditoria ao repositório (webpi)

Data: 2026-11-23 · feito por: agente (sessão pi dentro do próprio webpi)
Método: leitura de `server.py` (1219 linhas), `static/app.js` (5104), `app.css` (1136),
`index.html`, `sw.js` (371), `tools/` (12 ferramentas); execução de `check_i18n`,
`py_compile`, `node --check`, `curl /api/status`, leitura de `webpi.log` (4747 linhas),
e os 23 cenários do `tools/uitest.mjs` corridos individualmente e em combinação (custos
medidos, na tabela em AGENTS.md).

## Veredicto

O código está em bom estado: guardas de segurança no sítio certo, zero código morto
(196 funções declaradas em `app.js`, todas referenciadas), zero `pi stderr`/`forbidden`
no log, sessões SSE estáveis durante horas, pruning de endpoints push a funcionar
(um `HTTP 410` tratado e podado). **A gordura não está no código — está na documentação
e no custo de verificação.** Os dois vermelhos que a suite devolvia eram **guardas
partidas**, não bugs da app; ambos resolvidos nesta sessão (A1 tocou a app, A2 só o harness).

---

## A. Vermelhos activos — **resolvidos a 2026-11-23** (prova e decisão em `docs/HISTORY.md`, «Decisions»)

### A1 — `nav` vermelho corrido isolado — **RESOLVIDO**

* Regra decidida pelo utilizador e aplicada: **uma só regra de data, em todos os tiers** —
  hora sozinha no próprio dia; `dd/mm` + hora dentro deste ano; data **com ano** quando o
  ano é outro. Saiu o `{ withYear: navWide() }` (`app.js:4188`) e o parâmetro `opts` de
  `fmtTs`: a app tinha um formatador único que dizia duas coisas diferentes conforme a
  largura da janela — exactamente a falha para que esse formatador existe.
* A aplicação do A1 desmentiu o diagnóstico inicial: além da regra, havia **guardas vazias**,
  mais antigas que a deriva da data:
  * `ndDateOk` lia `ndWide.dates` do **objecto-pai** (`const ndWide = nd || {}`, quando o
    resultado da leitura está em `nd.wide`) — vivia `undefined`, imprimia «[] … caixa que a
    contem undefined», e só podia ser false;
  * `noYear` lia `b.rows`, capturado ~390 linhas antes, de outro fixture;
  * o passo que compara tiers **não punha a janela no tier largo** (o passo anterior fazia
    `clearDeviceMetricsOverride` e a janela do harness é 520px): «desktop» era uma leitura de
    telemóvel a concordar consigo própria.
* Prova de que a guarda morde: forçar o ano em `fmtTs` (`(true || …)`) →
  `PROBLEM — false after the flags line above: ndDateOk`, com
  `["09:05","15/06/2026 09:05","15/01/2024 10:30"]` impresso; `app.js` restaurado por cópia
  exacta e verificado byte-a-byte. `nav` verde, 33 s.

### A2 — `net` verde isolado, vermelho em corrida (`okChurn`) — **RESOLVIDO**

* Causa real: o passo contava **linhas de todo o chat**, pelo que uma linha de momento deixada
  em voo por um cenário anterior era cobrada a este passo — uma guarda vermelha há um ano com
  a app a comportar-se exactamente como desenhada.
* Como está: (i) desarma o `resyncOnHello` pendente de outro cenário; (ii) **identifica** a
  linha da tempestade e afirma que um `flashTemp` repetido devolve **essa mesma elemento**, e
  que depois de algo ter chegado abaixo devolve **outra**, com exactamente duas
  `data-kind="resync"` no chat; (iii) remove o que outro cenário pintou por baixo da sua linha
  **e diz quantos removeu** (quer 0; acima disso a contaminação é reportada, não cobrada à app).
* Prova de que morde: `if (kind && false)` no `tempMsg` (dedup off) → vermelho com
  `{"sameLine":false,"newLine":false,"intruders":0}`.
* Consequência: `--scenario core` (o novo default, 13 guardas) fica **verde**; a linha de
  veredicto do `nav` passou a nomear as flags falsas em vez de «see the flags above».

## B. Higiene do repositório

1. **Não há repositório git.** `git status` → *not a repository*. Não há histórico, `diff`
   nem `revert`; é por isso que AGENTS.md precisa de regras sobre «restaurar por texto
   exacto» e de pastas `tools/glyph_backups/`. Um `git init` + primeiro commit é 100% offline
   e resolve a maioria desses trabalhos manuais. O `.gitignore` já está correcto (`webpi.log`,
   `webpi.pid`, `config.json`, `__pycache__/`, `old_logs/`). Custo: 2 min.
   **Recomendado antes de qualquer outra mudança.**
2. Ficheiros de runtime no directório de trabalho: `webpi.log` 440 KB, `old_logs/` 60 KB
   (3 gz), `__pycache__/` 76 KB, `webpi.pid`. Todos ignorados; a rotação própria funciona.
3. `config.json` (277 B) não contém segredos — só caminhos (a chave VAPID vive em
   `~/.config/webpi/vapid.pem`, 0600, fora da raiz servida).
4. `tools/glyph_backups/` está vazio — correcto por desenho.

## C. Documentação

1. **`AGENTS.md` estava em 2 939 linhas / 236 KB**; `README.md` 29 KB. Todo o contexto de uma
   tarefa era pago por esse ficheiro. Está agora: `AGENTS.md` ~1 009 linhas / 78 KB (regras +
   tabela de custo dos testes) e o original **preservado verbatim** em `docs/HISTORY.md`
   (3 010 linhas, com cabeçalho a dizer que se usa com `grep`).
2. **Deriva no mapa de globais** de `app.js` (linhas 3–60): cinco `let` de topo fora do mapa —
   `LANG`, `liveJoinedMid`, `lbIdx`, `lbStaged`, `lbTweenRaf`. O mapa declara ser a autoridade
   («the owner is the authority»); cinco nomes de fora é como ele começa a mentir.
   **Feito** (ver H4): `LANG` e `liveJoinedMid` entraram; os `lb*` passaram a estar nomeados.
3. `README.md` actualizado (tiers do harness + `docs/HISTORY.md` na árvore).

## D. Segurança e privacidade (verificado no código, não presumido)

* **Guardas presentes e correctas**: `Host` allowlist anti-DNS-rebinding (`server.py:824`),
  `Origin` nos POSTs (`831`), `commonpath` nos estáticos (`1103`), confinamento do `session`
  em `/api/session_times` (`696-717`), `delete_session` com realpath + commonpath +
  `.jsonl` + `force` para a sessão activa (`1060-1096`), `8 MB` e parse de `Content-Length`
  (`866-879`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Cache-Control: no-store`, CSP no `index.html:9` **sem** `unsafe-inline` em `script-src`.
  Bind 127.0.0.1; `LAN_MODE` só desliga as guardas se o host pedido não é loopback.
* **Três superfícies sem confinamento, por desenho** — merecem uma linha escrita para ninguém
  assumir que «todas as rotas» são confinadas: `/api/browse` (`1184`) lista qualquer
  directório legível; `/api/mkdir` (`1042`) cria pastas onde o utilizador escrever; `GET` não
  verifica `Origin` (só `Host`) — defensável (não há cabeçalhos CORS e um `EventSource`
  cross-origin não lê a resposta), mas é decisão que deve estar escrita.
  Máquinas partilhadas: qualquer processo/utilizador local pode conduzir o pi (a fronteira de
  confiança é o loopback; a app não tem autenticação — documentado).
* **Bibliotecas *vendored* envelhecidas** (`static/vendor/`): DOMPurify **3.1.6**, marked
  **12.0.2**, jsdiff sem versão. O único ponto de XSS do projecto é `app.js:735`
  (`DOMPurify.sanitize(marked.parse(text))`) sobre texto que o pi escreveu — e esse texto pode
  vir de um repositório/página que o pi leu (caminho injection→XSS). A CSP e o `esc()` ajudam,
  mas o sanitizador é a última linha. Actualizar mantém-se offline: descarregar uma vez e
  substituir o ficheiro em `static/vendor/`.
* Sem CORS headers, sem cookies, sem autenticação, sem pedidos de saída além do push
  (confirmado: `/api/*` só localhost; push → fcm.googleapis.com).

## E. Desempenho e robustez

* `list_sessions()` (`server.py:754`) lê **todos** os `*.jsonl` da directoria para arranjar a
  primeira mensagem e o nome; já não faz parse JSON depois da pré-visualização, mas continua
  O(bytes totais) por pedido. Com sessões de ~1 MB e dezenas de ficheiros, `/api/sessions` é a
  rota mais cara da app. Um cache por (path, mtime, size) seria barato; não é urgente.
* SSE com `ThreadingHTTPServer`: uma thread por janela; no log há links de 22 581 s com
  212 311 eventos — saudável; `sse close … died=BrokenPipeError` é o normal.
* `queue.get(timeout=10)` + ping a cada 15 s: correcto.
* Zero `Traceback` no log; 9 `bridge exit`, todos `code=0`.

## F. Onde está (e onde não está) a gordura

| Coisa | Tamanho | Nota |
|---|---|---|
| `AGENTS.md` (antes) | 236 KB / 2 939 linhas | **a** gordura; agora 78 KB + arquivo |
| `tools/uitest.mjs` | ~5 850 linhas / 23 cenários | caro de **correr**, não de ler; agora tem tiers |
| `static/app.js` | 5 104 linhas, 196 funções, 0 mortas | sem gordura detectável por ferramenta |
| `static/app.css` | 1 136 linhas | tokens todos usados (verificado com script), nenhum `var()` sem *fallback* onde importa |
| `server.py` | 1 219 linhas | coeso; faltava uma linha sobre `/api/browse`/`/api/mkdir` |

## G. O que mudou nesta sessão

1. `AGENTS.md` reescrito (regras apenas) + original integral em `docs/HISTORY.md`;
   `README.md` com a árvore e os tiers.
2. `tools/uitest.mjs`: **tiers** (`core` 13 / `area` 8 / `deep` 2), `--scenario <nome>` e
   `<a+b>`, **default = `core`** em vez de `all`, abort immediato com nome errado (uma corrida
   vazia lia-se como «tudo bem»), e impressão do tempo pago + quantos cenários correram. As 23
   guardas ficaram intactas — mudou só o preço por defeito.
3. **A1 (app)**: `fmtTs` com uma só regra e um só comportamento em qualquer tier; as três
   guardas vazias do `nav` corrigidas. `nav` verde, `core` verde.
4. **A2 (harness)**: o passo de churn do `net` afirma identidades e estabelece a sua própria
   pré-condição.
5. Regras novas em AGENTS.md, uma linha cada: a regra da data; «a guarda lê o sub-objecto que
   afirma ler»; «identidade ganha a contagem»; «um check de tier põe a página no tier»; «uma
   afirmação de que a guarda funciona vem com a mutação que prova que morde».

## H. Estado das ações propostas (2026-11-23)

1. **`git init` — adiado pelo utilizador** («quero esse para outra altura»). É o único item
   em aberto que muda a forma como se trabalha aqui: enquanto não houver VCS, «restaurar» é
   trabalho manual e as regras de `cp`/texto-exacto do AGENTS.md continuam necessárias.
2. A1, A2 — **feitos** (ver secção A).
3. `static/vendor/purify.min.js` **DOMPurify 3.1.6 → 3.5.0**, com SHA-256 igual ao artefacto
   publicado no npm. **`marked` fica em 12.0.2 de propósito**: a linha publicada está na 18.x,
   são seis *majors* de mudança de forma do HTML que o CSS e as guardas leem — não é bump de
   segurança, logo é uma decisão separada, com verificação visual à frente.
4. Mapa de globais de `app.js`: acrescentados `LANG` e `liveJoinedMid`; a linha `lb*` passou a
   nomear `lbIdx`/`lbCtxOwner`/`lbStaged`/`lbTweenRaf`.
5. AGENTS.md diz agora por escrito que `/api/browse` e `/api/mkdir` **não** são confinados por
   desenho e que `GET` vê `Host` mas não `Origin` (o README já o dizia).
6. `tools/check.sh`: a tabela de verificação como um comando (`words`, `area <cenário>`,
   `behaviour`, `server [cenário]`, `global`); encaminha `--port/--keep/--shots`, nunca
   reinicia nada, e para a classe `words` não abre browser nenhum.

### Achado extra desta ronda (flake, não regressão)

Uma corrida completa apanhou `nav` vermelho em `rampOk`: o passo definia
`scrollTop = scrollHeight - clientHeight - 14` e lia a opacidade 400 ms depois; na corrida de
23 guardas a lista tinha crescido por baixo, a distância real era ~40 px e o veredicto não
dizia porquê. O passo agora **reafirma** o scroll até segurar a distância que pediu (máx. 4
tentativas) e imprime «distance actually held». `nav` isolado: `0.519 / 14px`; na corrida
completa: o mesmo, **23 guardas verdes em 224 s**.

---

**Nota posterior (mesmo dia).** As contagens deste documento (23 cenários / 224 s) eram
verdadeiras à hora em que foi escrito; a suite tem agora **24 cenários e 247 s** (entrou
`windows`, 19 s, no tier `area`). A tabela viva dos custos está no `AGENTS.md`.

---

**Nota posterior (2026-11-23, mais tarde no mesmo dia).** O item H.1 estava ultrapassado
quando este documento foi lido: **há repositório git** (`main`, primeiro commit `84c043d`,
50 ficheiros; `.gitignore` cobre `webpi.log`, `webpi.pid`, `config.json`, `old_logs/`,
`__pycache__/`). Isto muda a forma de trabalhar descrita no H.1 — «restaurar é trabalho
manual» passou a ter porta mais barata, e o `AGENTS.md` diz agora qual: *commitar antes de
matar*; `git checkout -- <ficheiro>` desfaz o ficheiro **inteiro**, incluindo o trabalho da
vez. O que se mantém é a regra dentro de uma mesma vez: repor por texto exacto.

---

**Nota posterior (2026-11-23, ao fim do dia).** O §H.3 ficou ultrapassado: **o `marked`
passou a 18.3.0**. A razão pela qual estava preso («seis *majors* de mudança de forma do
HTML que o CSS e as guardas leem») é plausível e **falsa quando medida**: num corpus de 49
blocos do que o pi produz, 4 diferem e nenhum muda marcas — e com o único bloco visível de
fora, os *screenshots* com o CSS real da app são **pixel-idênticos**. Sondas e números em
`docs/HISTORY.md` (`tools/markdiff.mjs`, `tools/markshot.mjs`).
