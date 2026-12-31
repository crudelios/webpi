const $ = id => document.getElementById(id);

// ---------------------------------------------------------------- page globals
// app.js is a classic script ON PURPOSE: its top-level names are page globals
// and tools/uitest.mjs drives the real client through them — do not wrap this
// file in an IIFE or a module without updating that tool (AGENTS, "JS changes").
// The mutable state, grouped by who OWNS it; the owner is the authority — read
// state through it, do not write these variables from somewhere else:
//   session & launch   currentDir (the directory you are BROWSING) vs activeCwd/
//                      activeSession (PI's truth, from status/hello/get_state);
//                      userStopped (set by Stop and by deleting the live session,
//                      kills hello's auto-resume), launchInFlight, sessionLoaded.
//   command plumbing   cmdId + pending (id -> answer handler): postCommand sends
//                      and registers; handlePiEvent resolves answers arriving
//                      over the SSE, matched by id (one retry on timeout).
//   the live turn      streaming (authority: get_state().isStreaming, mirrored
//                      by agent_start/agent_settled and refreshState); busyEl/
//                      busyT0/busyTimer/busyPend (ONLY showBusy/hideBusy touch
//                      them); liveAssistantEl/liveText/liveRaf/liveStartTs/
//                      liveSplit/lastLiveBubble (the segmented live bubbles);
//                      liveTools/liveBuild (running tool cards); runningExec (the
//                      entries whose timer the summary still ticks — syncLiveTail
//                      registers the card a redraw re-created); completedIds (ids pi
//                      already finished: the SSE-replay dedupe, capped, oldest goes); liveThinking,
//                      turnThink; compacting/compactNotice/compactTxt/
//                      compactEventAt (the 🗜 pair — one door: syncCompactNotice);
//                      chatDrawn/liveMsgEls (what is alive before the first history
//                      draw — attachLive parks it, reattachLiveMsg puts it back);
//                      restoreAsked (the ONE /api/live_turn question per draw; the redraw
//                      is its only owner), restoreSeq (a newer draw drops an old answer),
//                      liveJoinedMid (this page JOINED a message already in flight — from
//                      a fold reply whose startedAt predates the bubble, or from a delta
//                      whose block *_start never arrived — the assistant message_end then
//                      redraws quietly, because the file knows the front never seen);
//                      liveStarts/liveMidBlock/liveMsgEpoch (which content blocks THIS page
//                      has seen begin, whether a delta arrived for one it had not seen
//                      begin, and which message that numbering belongs to: closeLiveTextBlock
//                      answers text_end with the block's authoritative content).
//   history rendering  HIST_CARDS/HIST_ORPHANS (a toolCall and its result become
//                      ONE card; cleared whenever the chat is wiped); HIST_DUR/
//                      HIST_TOOLS (from /api/session_times — also the missing
//                      duration that marks a tool run as interrupted, unless a
//                      turn is open: syncLiveTail); LAST_COMP (quantas compactações o
//                      FICHEIRO da sessão em ecrã teve — chega com esses tempos, porque
//                      é a mesma varredura; paintStats é o único pintor e só pinta a
//                      resposta da sessão que ainda está aberta); orphanOut (the output a just-
//                      wiped running card had, handed to the card the redraw
//                      re-creates); BRANCH/BRANCH_CUT/FRONTIER (the pager).
//   the SSE link       sse, lastEventAt (any arriving event stamps it), sseSince
//                      (sseStale's clock, with the CONNECTING grace), resyncOnHello
//                      (a rebuild deferring its redraw until hello proves the
//                      link), offlineShown/offlineCard (the absence, painted in
//                      ONE place), silence (ding()'s quiet oscillator, nothing else).
//   scroll pinning     stickBottom (the chat scroll handler sets it; every
//                      programmatic jump away from the bottom disarms it FIRST),
//                      lastTop/lastSH (delta detection), rollQuiet (a just-finished
//                      roll must not re-arm the pin through its height change),
//                      scrollDeferred (batchScroll only: while a batch is in
//                      flight smartScroll() is silent and the batch lands it once),
//                      sliding (the details mid-roll: a height change while a roll is
//                      in flight is not a human scroll).
//   status line        LAST_ST/LAST_MODEL/LAST_USAGE/LAST_SESSIONS/LAST_STATS — kept ONLY so
//                      a language switch or a repaint redraws the chrome without
//                      asking pi again (they are hints, never authority).
//   language           LANG (the picked language, persisted as webpi:lang, unknown code →
//                      'en'; the I18N dictionaries are READ, never mutated — a translated
//                      string is never written back into history).
//   chrome modules     BULK_CAP (the ceiling of a bulk expand/collapse, which
//                      materializes bodies — see bulkSet); bulkLeave/bulkUnclamp (the
//                      header menu's hover world: a mouse opens it on the button's own
//                      area and it closes 150ms after the pointer is out of the button
//                      AND out of the popup; bulkUnclamp is the deferred drop of the
//                      position offset — hideKMenus() clears both); wl/wlWanted/wlWarned/wlRetry/wlPend (wake lock, door:
//                      wakeHold); PUSH_KEY/swReg/WORKER_REV (web push; WORKER_REV
//                      is what reportWorkerRev() read back from the worker — rev,
//                      shell and how warm this device's cache is); commands
//                      (autocomplete list from get_commands); MODEL_INPUT (the
//                      📎 gate, from get_state); attachImgs (staged chips);
//                      lbIdx/lbCtxOwner/lbStaged/lbTweenRaf and the rest of lb*
//                      (lightbox state, all local to that module: which slide is showing,
//                      whose strip text it is, whether the stage shows the composer's
//                      staged images, and the glide's rAF handle); tempMsgs
//                      (the fading notice lines); extRaf/rampTok (sticky-header
//                      plumbing); dragDepth (#dropZone enter/leave counter);
//                      sbEl/dragSuppress (the drawer gestures); uidSeq (the one
//                      door that hands out the ids a <summary> names itself with,
//                      see ariaName()); mainEl +
//                      --nav-top (the FAB's anchor: the chat's centre in main);
//                      BRANCH/BRANCH_CUT/FRONTIER (the pager: the tree, how far it
//                      is rendered, the marker itself); navListEl (the jump list's
//                      rows scroller — rebuilt with the list, and the box whose
//                      scroll markMore() reads for the cut-off cues);
//                      sideAway (the desktop sidebar's collapsed state, persisted as
//                      webpi:side — expanded by default; doors: sideToggle() from the
//                      header button, applySide() paints it);
//                      sideRollTok (the desktop sidebar's roll handover token: a newer
//                      toggle owns the box, cancelSideRoll() lets go of it).
// Keep this map honest: a new top-level mutable belongs here, or it rots.

// ---------------------------------------------------------------- i18n
// All user-facing text lives here; keys are identical across languages.
// Default language is English; switch it in the sidebar dropdown.
const I18N = {
  pt: {
    side_show: 'Mostrar a barra lateral', side_hide: 'Esconder a barra lateral',
    side_open: 'Abrir a barra lateral',
    dirs: 'Diretórios', path_hint: 'Caminho do diretório',
    grp_sessions: 'Sessões', grp_options: 'Opções',
    grp_show_tt: 'Mostrar {what}', grp_hide_tt: 'Esconder {what}',
    go: 'Ir', new_session: '➕ Sessão nova aqui', new_folder: '📁＋ Nova pasta',
    favs: 'Favoritas', dir_now: 'Diretório atual',
    path_tap: 'Toque para alterar',
    fav_add: 'Estrelar esta pasta', fav_remove: 'Tirar dos favoritos',
    fav_full: 'a lista de favoritas fica-se por {max} pastas; esta não foi adicionada',
    fav_failed: 'não foi possível guardar as favoritas: {err}',
    srv_nonexistent: 'esse diretório não existe',
    srv_permission: 'sem permissão para ler esse diretório',
    bulk_tt: 'mostrar ou esconder as tools e o raciocínio', bulk_hdr: 'Ferramentas e raciocínio',
    bulk_open_tools: 'Expandir todas as tools', bulk_close_tools: 'Fechar todas as tools',
    bulk_open_think: 'Mostrar todo o raciocínio', bulk_close_think: 'Esconder todo o raciocínio',
    bulk_tool_n_s: '{n} tool', bulk_tool_n_p: '{n} tools',
    bulk_think_n_s: '{n} raciocínio', bulk_think_n_p: '{n} raciocínios',
    bulk_closed_s: '{n} fechada', bulk_closed_p: '{n} fechadas',
    bulk_hidden_s: '{n} escondido', bulk_hidden_p: '{n} escondidos',
    bulk_think_opt: '💭 «raciocínio sempre visível» está ligado: as bolhas novas nascem abertas',
    bulk_capped: 'limite de {cap} bolhas atingido: {n} alteradas (o resto fica como estava)',

    sessions_here: 'Sessões neste diretório', no_sessions: 'sem sessões', no_title: '(sem título)',
    active_session: 'Sessão ativa', none: 'nenhuma', abort: 'Abortar', compact: '🗜 Compactar', stop_pi: 'Parar pi',
    model: 'Modelo', reasoning: 'Raciocínio', keep_reasoning: '💭 raciocínio sempre visível',
    notify_done: '🔔 som e vibração no fim da resposta',
    wake_hold: '☀\uFE0F ecrã acordado durante a resposta',
    wake_tt: 'Pede o bloqueio de ecrã só enquanto uma resposta está em curso e liberta-o no fim; o browser tira-lo de volta quando a janela fica escondida.',
    push_opt: '↗ push quando o pi responder',
    push_tt: 'Envia um push quando a resposta termina — é o único aviso que ainda chega quando o Android congela a janela em segundo plano. É o único pedido de rede de saída de toda a app e só existe se o config.json do servidor o pedir; precisa de internet na máquina do webpi.',
    push_ok: 'Push activo: o servidor ficou com o endpoint deste browser.',
    push_off: 'Push desligado: este browser saiu da lista do servidor.',
    push_fail: 'Push não resultou: {err}',
    push_timeout: 'o browser não respondeu ao pedido (sem serviço de push?)',
    wake_denied: 'o browser recusou o bloqueio de ecrã ({err})',
    notif_ready: 'O pi acabou de responder',
    enter_mode: 'Tecla Enter',
    enter_nl: 'Enter = nova linha (enviar: botão ou Ctrl+Enter)',
    enter_send: 'Enter envia (Shift+Enter = nova linha)',
    // the placeholder only LABELS the box; the Enter chord is an explicit sidebar
    // option, so it is not repeated here. "prompt" stays untranslated on purpose:
    // Portuguese has no agreed word for it (and the user types it in this box).
    input_placeholder: 'Insira o prompt',
    input_hint_send: 'Enter envia; Shift+Enter faz nova linha',
    input_hint: 'Enter faz nova linha; envia com o botão ou Ctrl+Enter',
    send: 'Enviar', steer_btn: 'Redirecionar', interrupt_btn: 'Interromper',
    pi_stopped: 'pi parado', pi_running: 'pi ativo', new_file: 'nova',
    title_top: 'Ir para o topo', title_bottom: 'Ir para o fim (retoma o auto-scroll)', close_menu: 'fechar menu',
    who_user: 'utilizador', who_user_steer: 'utilizador · redirecionamento',
    err_no_connection: 'sem ligação ao servidor', err_no_response: 'sem resposta do servidor (ligação caída?)',
    offline: '⚠ sem ligação', reconnecting: '⚠ a reconectar…',
    connection_restored: 'ligação reposta', resync_reconnect: 'a reiniciar a ligação e ressincronizar…',
    reload_needed: 'o rebusca não respondeu — a recarregar a página…',
    offline_chat: 'Sem servidor: não há conversa para mostrar.',
    offline_retry: '↻ Tentar de novo',
    resuming: 'a retomar a última sessão…', session_started: 'sessão iniciada em {cwd}',
    pi_exited: 'o processo pi terminou (exit {code})', command_failed: 'comando falhou: {err}',
    model_set: 'modelo: {name}', model_error: 'não foi possível mudar de modelo',
    attach_hint: 'Anexar imagem (ou colar/espaçar ficheiros)', attach_novision: 'o modelo atual não aceita imagens',
    attach_view: 'ver em tamanho completo',
    attach_max: 'máximo 4 imagens por mensagem', attach_bad: 'a imagem não pôde ser lida',
    ac_hint: 'os comandos / vêm do pi: extensões suas, templates de prompt (~/.pi/agent/prompts/*.md, ou .pi/ do projeto) e skills (skill:nome)',
    drop_files: 'Arraste imagens para as enviar ao pi',
    lb_open: 'abrir imagem em janela própria',
    lb_close: 'fechar imagem', lb_prev: 'imagem anterior', lb_next: 'imagem seguinte',
    chip_remove: 'remover anexo',
    lb_delete: 'apagar este anexo',
    gallery: '🖼️ Ver média',
    gallery_hint: 'abrir as {n} imagens da sessão',
    gallery_empty: 'a sessão não tem imagens',
    reasoning_error: 'não foi possível definir o raciocínio', model_error_msg: 'erro do modelo: {err}',
    mkdir_prompt: 'Nome da nova pasta em {dir}:', mkdir_error: 'não foi possível criar: {err}',
    del_session: 'apagar esta sessão', del_confirm: 'apagar para sempre?',
    del_confirm_active: 'parar o pi e apagar para sempre?',
    deleted: '🗑 sessão apagada: {title}', deleted_active: '🗑 sessão apagada (pi parado): {title}',
    del_failed: 'não foi possível apagar a sessão: {err}',
    del_err_active_session: 'essa sessão é a ativa', del_err_not_found: 'já não existe',
    del_err_not_a_session_file: 'não é um ficheiro de sessão', del_err_missing_path: 'ficheiro não indicado',
    compact_already: 'já está a compactar…', compact_requested: 'compactação manual pedida.',
    compact_failed: 'compactação falhou: {err}', msg_rejected: 'mensagem rejeitada: {err}',
    reason_threshold: 'contexto a encher', reason_manual: 'manual', reason_overflow: 'contexto excedido',
    compact_running: '🗜 Compactação de contexto a decorrer ({reason})… as respostas podem demorar mais.',
    compact_running_state: '🗜 Compactação de contexto a decorrer… as respostas podem demorar mais.',
    live_truncated: '⋯ Esta resposta é demasiado longa para a restaurar por inteiro nesta página: o texto completo fica no histórico.',
    compact_failed_msg: '🗜 Compactação falhou: {err}', compact_aborted: '🗜 Compactação interrompida.',
    compact_done: '🗜 Compactação concluída: {before} → {after} tokens.', compact_end: '🗜 Compactação terminada.',
    processing: 'a processar', reading: 'a ler ≈ {n} tok', cached: '({n} em cache)',
    running: 'a executar…', preparing: 'a preparar…', tool_error: '✗ erro', tool_ok: '✓',
    interrupted: 'interrompida',
    args_label: 'argumentos:', result_label: 'resultado:',
    lbl_command: 'Comando', lbl_content: 'Conteúdo do ficheiro', lbl_edits: 'Edições',
    lbl_args: 'Argumentos', lbl_result: 'Resultado', timeout_in: '(com timeout em {t})',
    // the words of a scalar-only tool card («• Ficheiro: a.txt»): chrome we draw, so
    // they follow the language — the VALUES (a path, a number) are pi's and never do
    fld_path: 'Ficheiro', fld_offset: 'Offset', fld_limit: 'Linhas',
    // the two blocks of an edit while it is still being typed (the final view is the
    // coloured diff; the live one has no diff yet, so it says which block is which)
    fld_edit_old: 'Antigo', fld_edit_new: 'Novo', fld_edit_n: 'Edição {n}',
    options: 'opções', copy: '📋 copiar texto', copied: '✓ copiado',
    // the copy chip of a code block: its name lives in title/aria-label, never as text
    copy_block: 'Copiar o bloco de código', copied_block: 'Copiado',
    line_s: 'linha', line_p: 'linhas', added_s: 'acrescentada', added_p: 'acrescentadas',
    removed_s: 'apagada', removed_p: 'apagadas', written_s: 'escrita', written_p: 'escritas',
    read_s: 'lida', read_p: 'lidas', out_lines: '↩ {n} {lines} de saída', res_lines: '↳ {n} {lines} de resultado',
    out_omitted: '{n} linhas anteriores omitidas — o menu ⋯ copia tudo',
    chat_start: 'início da conversa',
    // jump between my messages: the chip, its tooltip, the popup's own head and
    // the pager row. The list rows are MY words and are never translated.
    nav_chip: 'As minhas mensagens', nav_tt: 'Saltar entre as mensagens que eu enviei (só as que já estão carregadas).',
    nav_title: 'as minhas mensagens',
    nav_load_s: '⬆ carregar a mensagem anterior',
    nav_load_p: '⬆ carregar as {n} mensagens anteriores',
    nav_img_only: '🖼️ (só imagem)',
    compact_more: '⬆ conversa compactada — carregar a conversa anterior',
    compact_more_n: '⬆ conversa compactada — carregar as {n} mensagens anteriores',
    compact_loading: '⬆ a carregar…', compact_retry: '⬆ falhou o carregamento — tentar de novo',
    compact_card: '✂️ compactação anterior',
    compact_tokens: '{n} tokens antes de compactar',
    stats_tokens_lbl: 'Tokens:',
    stats_tokens_val: '{i} in / {o} out',
    stats_context_lbl: 'Contexto:',
    stats_context_val: '{p}% de {w}',
    compactions_s: 'compactação',
    compactions_p: 'compactações',
    interface: 'Interface',
  },
  en: {
    side_show: 'Show the sidebar', side_hide: 'Hide the sidebar',
    side_open: 'Open the sidebar',
    dirs: 'Directories', path_hint: 'Directory path',
    grp_sessions: 'Sessions', grp_options: 'Options',
    grp_show_tt: 'Show {what}', grp_hide_tt: 'Hide {what}',
    go: 'Go', new_session: '➕ New session here', new_folder: '📁＋ New folder',
    favs: 'Favourites', dir_now: 'Current folder',
    path_tap: 'Tap to change',
    fav_add: 'Star this folder', fav_remove: 'Remove from favourites',
    fav_full: 'the favourites list stops at {max} folders; this one was not added',
    fav_failed: 'could not save the favourites: {err}',
    srv_nonexistent: 'that directory does not exist',
    srv_permission: 'no permission to read that directory',
    bulk_tt: 'show or hide the tools and the reasoning', bulk_hdr: 'Tools and reasoning',
    bulk_open_tools: 'Expand all tools', bulk_close_tools: 'Collapse all tools',
    bulk_open_think: 'Show all reasoning', bulk_close_think: 'Hide all reasoning',
    bulk_tool_n_s: '{n} tool', bulk_tool_n_p: '{n} tools',
    bulk_think_n_s: '{n} reasoning', bulk_think_n_p: '{n} reasoning bubbles',
    bulk_closed_s: '{n} closed', bulk_closed_p: '{n} closed',
    bulk_hidden_s: '{n} hidden', bulk_hidden_p: '{n} hidden',
    bulk_think_opt: '💭 "always show reasoning" is on: new bubbles are born open',
    bulk_capped: 'the {cap}-bubble limit was reached: {n} changed, the rest left as they were',
    sessions_here: 'Sessions in this directory', no_sessions: 'no sessions', no_title: '(untitled)',
    active_session: 'Active session', none: 'none', abort: 'Abort', compact: '🗜 Compact', stop_pi: 'Stop pi',
    model: 'Model', reasoning: 'Reasoning', keep_reasoning: '💭 always show reasoning',
    notify_done: '🔔 sound & vibration at the end of a reply',
    wake_hold: '☀\uFE0F keep the screen awake while pi answers',
    wake_tt: 'Asks for the screen lock only while a reply is in flight and releases it at the end; the browser takes it back when the window is hidden.',
    push_opt: '↗ push when pi answers',
    push_tt: 'Sends a push when the reply finishes — the only alert that still arrives when Android freezes the backgrounded window. It is the one outbound network request in the whole app and it exists only if the server\'s config.json asks for it; it needs internet on the webpi machine.',
    push_ok: 'Push on: the server kept this browser\'s endpoint.',
    push_off: 'Push off: this browser left the server\'s list.',
    push_fail: 'Push failed: {err}',
    push_timeout: 'the browser never answered the request (no push service?)',
    wake_denied: 'the browser refused the screen lock ({err})',
    notif_ready: 'pi has finished answering',
    enter_mode: 'Enter key',
    enter_nl: 'Enter = new line (send: button or Ctrl+Enter)',
    enter_send: 'Enter sends (Shift+Enter = new line)',
    input_placeholder: 'Type your prompt',
    input_hint_send: 'Enter sends; Shift+Enter inserts a newline',
    input_hint: 'Enter inserts a newline; send with the button or Ctrl+Enter',
    send: 'Send', steer_btn: 'Redirect', interrupt_btn: 'Stop',
    pi_stopped: 'pi stopped', pi_running: 'pi active', new_file: 'new',
    title_top: 'Go to top', title_bottom: 'Go to bottom (re-arm auto-scroll)', close_menu: 'close menu',
    who_user: 'user', who_user_steer: 'user · steer',
    err_no_connection: 'no connection to the server', err_no_response: 'no response from the server (connection lost?)',
    offline: '⚠ no connection', reconnecting: '⚠ reconnecting…',
    connection_restored: 'connection restored', resync_reconnect: 'restarting connection and resyncing…',
    reload_needed: 'the refetch never answered — reloading the page…',
    offline_chat: 'No server: there is no conversation to show.',
    offline_retry: '↻ Try again',
    resuming: 'resuming last session…', session_started: 'session started in {cwd}',
    pi_exited: 'pi process exited (exit {code})', command_failed: 'command failed: {err}',
    model_set: 'model: {name}', model_error: 'could not change model',
    attach_hint: 'Attach image (or paste / drop files)', attach_novision: 'the current model does not accept images',
    attach_view: 'view full size',
    attach_max: 'at most 4 images per message', attach_bad: 'the image could not be read',
    ac_hint: 'slash commands come from pi: its extensions, prompt templates (~/.pi/agent/prompts/*.md, or the project .pi/) and skills (skill:name)',
    drop_files: 'Drop images to send them to the pi',
    lb_open: 'open image in its own window',
    lb_close: 'close image', lb_prev: 'previous image', lb_next: 'next image',
    chip_remove: 'remove attachment',
    lb_delete: 'delete this attachment',
    gallery: '🖼️ View gallery',
    gallery_hint: 'open the session\'s {n} images',
    gallery_empty: 'the session has no images',
    reasoning_error: 'could not set the reasoning level', model_error_msg: 'model error: {err}',
    mkdir_prompt: 'Name of the new folder in {dir}:', mkdir_error: 'could not create: {err}',
    del_session: 'delete this session', del_confirm: 'delete for good?',
    del_confirm_active: 'stop pi and delete for good?',
    deleted: '🗑 session deleted: {title}', deleted_active: '🗑 session deleted (pi stopped): {title}',
    del_failed: 'could not delete the session: {err}',
    del_err_active_session: 'that session is the active one', del_err_not_found: 'it is already gone',
    del_err_not_a_session_file: 'not a session file', del_err_missing_path: 'no file given',
    compact_already: 'compaction already running…', compact_requested: 'manual compaction requested.',
    compact_failed: 'compaction failed: {err}', msg_rejected: 'message rejected: {err}',
    reason_threshold: 'context filling up', reason_manual: 'manual', reason_overflow: 'context exceeded',
    compact_running: '🗜 Context compaction running ({reason})… responses may take longer.',
    compact_running_state: '🗜 Context compaction running… responses may take longer.',
    live_truncated: '⋯ This answer is too long to restore in full on this page: the whole text stays in the history.',
    compact_failed_msg: '🗜 Compaction failed: {err}', compact_aborted: '🗜 Compaction interrupted.',
    compact_done: '🗜 Compaction complete: {before} → {after} tokens.', compact_end: '🗜 Compaction finished.',
    processing: 'processing', reading: 'reading ≈ {n} tok', cached: '({n} cached)',
    running: 'running…', preparing: 'preparing…', tool_error: '✗ error', tool_ok: '✓',
    interrupted: 'interrupted',
    args_label: 'arguments:', result_label: 'result:',
    lbl_command: 'Command', lbl_content: 'File content', lbl_edits: 'Edits',
    lbl_args: 'Arguments', lbl_result: 'Result', timeout_in: '(with a timeout of {t})',
    fld_path: 'File', fld_offset: 'Offset', fld_limit: 'Lines',
    fld_edit_old: 'Old', fld_edit_new: 'New', fld_edit_n: 'Edit {n}',
    options: 'options', copy: '📋 copy text', copied: '✓ copied',
    copy_block: 'Copy this code block', copied_block: 'Copied',
    line_s: 'line', line_p: 'lines', added_s: 'added', added_p: 'added',
    removed_s: 'removed', removed_p: 'removed', written_s: 'written', written_p: 'written',
    read_s: 'read', read_p: 'read', out_lines: '↩ {n} {lines} of output', res_lines: '↳ {n} {lines} in result',
    out_omitted: '{n} earlier lines omitted — the ⋯ menu copies everything',
    chat_start: 'start of the conversation',
    // jump between my messages: the chip, its tooltip, the popup's own head and
    // the pager row. The list rows are MY words and are never translated.
    nav_chip: 'My messages', nav_tt: 'Jump between the messages you sent (only the ones already loaded).',
    nav_title: 'my messages',
    nav_load_s: '⬆ load the earlier message',
    nav_load_p: '⬆ load the {n} earlier messages',
    nav_img_only: '🖼️ (image only)',
    compact_more: '⬆ conversation compacted — load the earlier messages',
    compact_more_n: '⬆ conversation compacted — load the {n} earlier messages',
    compact_loading: '⬆ loading…', compact_retry: '⬆ could not load — try again',
    compact_card: '✂️ earlier compaction',
    compact_tokens: '{n} tokens before compacting',
    stats_tokens_lbl: 'Tokens:',
    stats_tokens_val: '{i} in / {o} out',
    stats_context_lbl: 'Context:',
    stats_context_val: '{p}% of {w}',
    compactions_s: 'compaction',
    compactions_p: 'compactions',
    interface: 'Interface',
  },
};
let LANG = localStorage.getItem('webpi:lang') || 'en';   // English by default; pick PT in the sidebar
if (!I18N[LANG]) LANG = 'en';                            // unknown language → English
function T(key, vars) {
  // fallback chain: current language, then English (the reference dictionary
  // every other one is copied from), then the key itself — a typo shows loud
  let s = (I18N[LANG] || {})[key] ?? I18N.en[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll('{' + k + '}', v);
  return s;
}
const PL = (base, n, vars) => T(base + (n === 1 ? '_s' : '_p'), vars);   // singular/plural
// A label WE draw must follow the language of the page, so it remembers the key
// that produced it and is rewritten where it stands (relabelChat). The words pi
// wrote — message text, tool output, diffs, tool names, paths in a header — are
// never touched: rewriting history mid-session reads as a bug.
function putLbl(el, key, vars, lower, suffix) {
  if (!el) return;
  el.dataset.lbl = key; el.__lblVars = vars || null; el.__lblLower = !!lower;
  el.__lblSuffix = suffix || '';
  el.textContent = (lower ? T(key, vars).toLowerCase() : T(key, vars)) + el.__lblSuffix;
}
// a countable noun: the plural is re-derived from the COUNT, never from the
// language the line was born in
function putLblN(el, base, n) {
  if (!el) return;
  el.dataset.lbl = base + (n === 1 ? '_s' : '_p');
  el.textContent = PL(base, n);
}
// The same rule as putLbl, for a name that lives in an ATTRIBUTE: chrome we draw
// inside a control follows the language (the i18n rule), so the name of the ⋯ is
// re-derived on a swap like any other label — an AT user switching to Portuguese
// must hear «Opções», not «options» frozen at creation time.
function ariaLbl(el, key, vars) {
  if (!el) return;
  el.dataset.lblAria = key; el.__ariaVars = vars || null;
  el.setAttribute('aria-label', T(key, vars));
}

// A <summary>'s accessible name is its CONTENTS, and its contents include the ⋯
// button and the decorative 🔧 — so a screen reader announced «wrench bash
// preparing… ⋯» as the name of the toggle. Point the name at the two words that
// ARE the label (the tool name and its state) by id: the name is re-computed live
// (the «a executar… 3s» ticker keeps speaking) and never swallows the controls.
function ariaName(sum, ...parts) {
  const refs = [];
  for (const p of parts) {
    if (!p) continue;
    if (!p.id) p.id = 'wlab' + (++uidSeq);
    refs.push(p.id);
  }
  if (refs.length) sum.setAttribute('aria-labelledby', refs.join(' '));
}

function relabelChat() {
  for (const el of document.querySelectorAll('#chat [data-lbl]')) {
    if (!el.isConnected) continue;
    el.textContent = (el.__lblLower ? T(el.dataset.lbl, el.__lblVars).toLowerCase()
                                    : T(el.dataset.lbl, el.__lblVars)) + (el.__lblSuffix || '');
  }
  for (const el of document.querySelectorAll('#chat [data-lbl-aria]')) {
    if (!el.isConnected) continue;
    el.setAttribute('aria-label', T(el.dataset.lblAria, el.__ariaVars));
  }
}
// a tool card's stat: the WORD is ours (labelled), the numbers are pi's (plain).
// One writer, so the per-second «a executar…» ticker can update only the tail
// and never wipe the labelled word.
function setStat(el, spec) {
  if (!el) return;
  el.textContent = '';
  el.__statTail = null;
  const w = document.createElement('span');
  el.appendChild(w);
  if (spec && spec.key) putLbl(w, spec.key, spec.vars);
  if (spec && spec.tail) {
    const d = document.createElement('span');
    d.textContent = spec.tail;
    el.appendChild(d);
    el.__statTail = d;
  }
}
// « · 9000 linhas» appended as: separator+number (plain) + noun (labelled)
function addStatCount(el, sep, numText, base, n) {
  if (!el) return;
  el.appendChild(document.createTextNode(' ' + sep + ' ' + numText + ' '));
  const s = document.createElement('span');
  putLblN(s, base, n);
  el.appendChild(s);
}
function applyI18nStatic() {   // (re)translates static chrome; also refreshes
  //                      dynamic tooltips that were baked from T() at use time
  // the DOCUMENT language follows the page language: screen readers,
  // hyphenation and date heuristics all read <html lang>, which index.html
  // can only pre-seed (it cannot know the stored choice)
  document.documentElement.lang = LANG;
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = T(el.dataset.i18n); });
  if (typeof updateGalleryBtn === 'function') updateGalleryBtn();   // dynamic tooltip follows the language
  if (typeof updateNav === 'function') updateNav();   // the jump list is rebuilt, never cached
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = T(el.dataset.i18nPh); });
  document.querySelectorAll('[data-i18n-tt]').forEach(el => {
    el.title = T(el.dataset.i18nTt); el.setAttribute('aria-label', T(el.dataset.i18nTt));
  });
}

const chat = $('chat');
// auto-scroll: pinned to the bottom only when the user was already there (40px tolerance)
let stickBottom = true, lastTop = 0, lastSH = 0;
function nearBottom() { return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 40; }
// One layout per BATCH, not one per bubble: smartScroll() reads chat.scrollHeight
// and writes scrollTop, and every one of those forces a layout of the whole
// list. A redraw of 200 turns asks for it ~800 times — measured 8.5s of the
// 9.7s the redraw costs (and the pager pays the same tax per chunk). The
// renderers stay exactly as they are: whoever OWNS a batch defers the scroll and
// lands it once, when the last bubble is in.
let scrollDeferred = 0;
function smartScroll() { if (stickBottom && !scrollDeferred) chat.scrollTop = chat.scrollHeight; }
function batchScroll(fn) {
  scrollDeferred++;
  try { fn(); }
  finally {
    if (--scrollDeferred === 0 && stickBottom) chat.scrollTop = chat.scrollHeight;
  }
}
function forceScroll(el) {
  stickBottom = true;
  if (el) el.scrollIntoView({ block: 'end', behavior: 'auto' });
  else chat.scrollTop = chat.scrollHeight;
}
// keyboard opening/closing, or the mobile toolbar changing the layout:
// if pinned, realign with the bottom whenever the chat height changes
new ResizeObserver(() => { if (stickBottom) chat.scrollTop = chat.scrollHeight; updateFabs(); }).observe(chat);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => { if (stickBottom) chat.scrollTop = chat.scrollHeight; });
}
chat.addEventListener('scroll', () => {
  const top = chat.scrollTop, sh = chat.scrollHeight;
  const collapsed = sh < lastSH - 8;              // closing details shrinks the content abruptly
  // A manual roll-up/down changes the height over ~200ms and the browser
  // clamps/anchors scrollTop for it: neither is the user, so change nothing
  // while it runs. Just after it ends the clamp's scroll event may still be
  // in flight — it must not re-arm the pin either (scrolling all the way down
  // by hand, once that short window closes, still does).
  if (!collapsed && !sliding.size) {              // that is not the user — change nothing
    if (top < lastTop - 1) stickBottom = false;   // reading upwards: auto-scroll turns off
    else if (nearBottom() && performance.now() - rollQuiet > 150)
      stickBottom = true;                         // deliberately back at the bottom: re-arm
  }
  lastTop = top; lastSH = sh;
  updateFabs();
});
function updateFabs() {
  $('fabTop').style.display = (chat.scrollTop < 40) ? 'none' : '';
  $('fabBottom').style.display = stickBottom ? 'none' : '';
}
$('fabTop').onclick = () => chat.scrollTo({ top: 0, behavior: 'smooth' });
$('fabBottom').onclick = () => {
  // the same glide as its sibling above: a teleport past everything the
  // reader might still be glancing at on the way down reads as a glitch;
  // the pin is armed first, so growth arriving mid-glide still lands at
  // the bottom, and the scroll handler's «went up» test cannot fire on a
  // ride that only moves down
  stickBottom = true;
  chat.scrollTo({ top: chat.scrollHeight, behavior: 'smooth' });
  updateFabs();
};

// --- manual open/close: a slide, for human toggles ONLY ----------------------
// Unrolling downwards on expand, rolling up on collapse. Everything that
// flips .open from the code (the observer's auto-close, keepThinkOn,
// closeAllTools, history rendering) stays INSTANT on purpose: an animated
// auto-close would fight the auto-scroll and the sticky-header math.
const SLIDE_MS = 200, SLIDE_EASE = 'cubic-bezier(.3,.7,.3,1)', SLIDE_SHIFT = 10;
const sliding = new Set();      // details currently rolling (guards the scroll logic)
let rollQuiet = 0;              // when the last roll ended (see the scroll handler)
function slideTicker() {
  if (!sliding.size) return;
  if (stickBottom) smartScroll();                // pinned view follows the growth
  requestAnimationFrame(slideTicker);
}
// THE ROLL HANDOVER — the two rules every WAAPI roll in the app performs, in one place (a
// bubble's body, a sidebar group). Both exist because a roll can be REPLACED mid-flight:
//   1. the new roll CANCELS whatever is running — that is what lets a reversal start from
//      the height the eye is already at instead of snapping to a new one;
//   2. only the NEWEST roll may land the finish. A cancelled animation still runs its own
//      handler (its `finished` promise REJECTS, and both arms of `.then` are wired), so the
//      older roll WILL call back; if it acts it un-does the newer one. The token answers
//      «is this box still mine?».
// `prev` is the previous animation, or the array of them. The box keeps its own fields
// because each caller reads them for its mid-flight start height. The sidebar PANEL is
// deliberately not here: its roll is a CSS transform plus a timer, not an Animation, and
// `endSideRoll()` is already its single door.
function rollHandover(store, tokKey, prev) {
  const tok = Symbol();
  store[tokKey] = tok;
  if (Array.isArray(prev)) prev.forEach((a) => a.cancel());   // hand over to this roll
  else if (prev) prev.cancel();
  return (fn) => { if (store[tokKey] === tok) fn(); };
}

function slideBody(det, expand) {
  const body = det.querySelector('.dbody'), sum = det.querySelector('summary');
  if (!body) return;
  // The height the eye is looking at right now. A closed details reports the
  // body's *natural* rect (Chromium keeps it laid out, just not slotted), so
  // the rect is only trustworthy while one of our rolls is in flight.
  const mid = (det.__anims && det.__anims.length) ? body.getBoundingClientRect().height : null;
  const done = rollHandover(det, '__tok', det.__anims);
  det.__shutting = !expand;
  const nat = body.offsetHeight;                        // natural height (open, clipped box)
  if (!nat && !expand) return;                          // empty body: nothing to roll up
  const from = Math.min(mid === null ? (expand ? 0 : nat) : mid, nat);
  const p = nat ? Math.max(0, Math.min(1, from / nat)) : 0;   // how far the roll already got
  const o = { duration: SLIDE_MS, easing: SLIDE_EASE, fill: 'forwards' };  // no flash at the join
  const cs = getComputedStyle(det);
  const num = (n, d) => parseFloat((cs.getPropertyValue(n) || '').trim()) || d;
  const PADB = num('--padb', 12), RAD = num('--radius', 10);
  const SPB = num('--sumpb-open', 4), SPB_SHUT = num('--sumpb-shut', 9);
  const DBMT = num('--dbmt', -6);          // the wrapper's own margin: must go to 0 when shut
  const mix = (a, b) => (a + (b - a) * p).toFixed(2) + 'px';   // current look at progress p
  const A = [];
  // the body: clipped by its own animated height, sliding a few px as it rolls
  A.push(body.animate([
    { height: from + 'px', marginTop: mix(0, DBMT),
      transform: `translateY(${(expand ? -SLIDE_SHIFT * (1 - p) : 0).toFixed(2)}px)` },
    { height: (expand ? nat : 0) + 'px', marginTop: (expand ? DBMT : 0) + 'px',
      transform: `translateY(${(expand ? 0 : -SLIDE_SHIFT).toFixed(2)}px)` }], o));
  // the chrome (bubble bottom padding, header bottom padding + its sticky
  // release margin) rides along, so no piece of the bubble jumps by a step
  A.push(det.animate([
    { paddingBottom: mix(0, PADB) },
    { paddingBottom: (expand ? PADB : 0) + 'px' }], o));
  if (sum) A.push(sum.animate([
    { paddingBottom: mix(SPB_SHUT, SPB), marginBottom: mix(0, RAD) },
    { paddingBottom: (expand ? SPB : SPB_SHUT) + 'px',
      marginBottom: (expand ? RAD : 0) + 'px' }], o));
  det.__anims = A;
  sliding.add(det);
  requestAnimationFrame(slideTicker);
  const fin = () => done(() => {
    det.__tok = null; det.__shutting = false;
    const A2 = det.__anims; det.__anims = [];
    sliding.delete(det);
    rollQuiet = performance.now();
    if (!expand) { det.__userIntent = true; det.open = false; }  // shut look is now exact: no jump
    A2.forEach(a => a.cancel());                // release the fill (also rejects: fin re-runs, the token guard eats it)
    if (stickBottom) smartScroll();
  });
  Promise.all(A.map(a => a.finished)).then(fin, fin);   // cancelled: the next roll finishes it
}
// A click on a summary is human intent: we take over the toggling (and set
// det.__userIntent so the tool-card state machine stops auto-closing it) so
// the roll can run. Keyboard activation fires a click too.
chat.addEventListener('click', e => {
  const sum = e.target.closest('summary');
  if (!sum || e.target.closest('.kebab, .kmenu')) return;   // the menu lives inside the header
  const det = sum.closest('details');
  if (!det) return;
  // the body of a history bubble is painted on demand, and BEFORE the roll
  // measures: slideBody animates to the body's natural height, so an empty body
  // would animate to nothing and then jump
  materialize(sum.closest('.msg'));
  // the card machine always learns (a human-toggled bubble never belongs to the
  // automatic world again: __userIntent for one turn, __user for good)
  det.__userIntent = true;
  det.__user = true;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;   // native instant toggle
  e.preventDefault();                                       // we open/close it ourselves
  const expand = !det.open || det.__shutting;               // click during a roll-up = unroll again
  if (expand) { if (!det.open) det.open = true; slideBody(det, true); }
  else slideBody(det, false);
}, true);
let currentDir = null;      // directory shown in the browser
let activeCwd = null;       // cwd of the pi process
let activeSession = null;
let streaming = false;
let LAST_ST = [false, null, null];   // last updateStatus args (for live language switching)
let LAST_STATS = null;               // last get_session_stats answer (same reason: those
                                     // two lines of session numbers are words WE draw)
let statsSeq = 0;                    // fetchStats question number: an answer older than the
                                     // newest question asked is dropped (two message_ends close
                                     // fast and their answers can cross on the wire)
let LAST_MSG_KEY = null;             // fingerprint of the message list the chat was last drawn
                                     // from (session | count | last message ts:role). A resync
                                     // whose answer matches it brought NOTHING new, so the redraw
                                     // may keep the reader's place instead of the bottom.
let liveAssistantEl = null, liveText = '';
// The first history draw of a session, and the live things born before it (the doors, and
// why nothing is buffered: AGENTS, "the live turn" and "a refresh parks live things").
// Measured against a real pi (a throwaway RPC probe polling get_messages every 700ms through
// a whole turn): the assistant message a turn is still writing is NOT in that answer. So a
// refresh mid-turn used to strand the partial bubble: the wipe detached it, liveAssistantEl
// went on pointing at a detached node, the streamed text kept arriving into nothing, and the
// reader saw «nada até à bolha seguinte». The 🗜 and busy lines had the same bug in mirror:
// raised before the redraw, they landed ABOVE the history, at the top of the chat.
let chatDrawn = false;
let liveMsgEls = [];            // live elements of this turn, in creation order
let restoreAsked = false;       // the ONE question per draw to /api/live_turn (restoreLiveTurn)
let liveJoinedMid = false;      // the fold told us this page JOINED a message already in
// flight: our live copy of it is a TAIL, never the whole thing, so when that message ends
// the file is suddenly better informed than we are — see the redraw in `message_end`.
let cmdId = 0;
const pending = new Map();  // id -> handler for the answer

// --- last session/directory (localStorage) ---
const LS_KEY = 'webpi_state';
function loadState() { try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch { return {}; } }
function saveState(part) {
  localStorage.setItem(LS_KEY, JSON.stringify({ ...loadState(), ...part }));
}
let sessionLoaded = false;   // current session history already requested
let userStopped = false;     // the user stopped pi by hand → never resume on its own
let launchInFlight = false;  // avoid duplicate launches

if (window.marked) marked.setOptions({ breaks: true });

// ---------------------------------------------------------------- REST
async function api(path, opts) {
  try {
    const r = await fetch(path, opts);
    return await r.json();
  } catch {
    setOffline(T('offline'));
    return {error: T('err_no_connection')};
  }
}
function apiPost(path, obj) {
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                     body: JSON.stringify(obj) });
}
let offlineShown = false;
function setOffline(txt) {
  if (offlineShown) return;
  offlineShown = true;
  $('status').classList.remove('on');
  $('statusText').textContent = txt;
  // the bar is not the only place the absence must be said: with nothing on
  // screen the chat window must say it too (offlinePanel checks first, so a
  // conversation already on screen is never touched). This is the hook that
  // catches every way of finding out — a boot with the tunnel down, a failed
  // launch, a stalled link — not only the refetch that failed.
  offlinePanel();
}
function clearOffline() {
  if (!offlineShown) return;
  offlineShown = false;
  // repaint the bar from the last known state: clearing the flag alone left the
  // words «sem ligação» on screen with a green dot, until the next status change
  // happened to come along (with pi idle, that can be minutes — or never).
  updateStatus(...LAST_ST);
  if (offlineCard && offlineCard.isConnected) offlineCard.remove();   // the absence is over
  offlineCard = null;
  clearTempMsgs();                    // "restarting the link" is over: it goes now,
  flashTemp(T('connection_restored'), 'restored');  // and its replacement fades too
}

// Two failures look the same from here (a command answered by nobody) and are not the same
// thing, and the difference is one request: if /api/status answers, the server is alive and
// the page or its link is what is broken, so reloading is right — that is what the user does
// by hand, and the app is local — but only ONCE per tab (sessionStorage outlives a reload but
// not a new visit). If it answers nothing there is no server to reload INTO, and with the
// shell in the service worker's cache the offline page loads happily, so an unconditional
// auto-reload would fire again 900ms later, forever; that case gets the honest notice in the
// chat window instead (AGENTS, "the offline shell").
function offlineOrReload() {
  api('/api/status').then(st => {
    if (st && !st.error) {
      pushAdopt(st.push);                     // the server proved itself: the push
                                              // row follows it, not only the boot
      let already = false;
      try { already = sessionStorage.getItem('webpi:reloaded') === '1'; } catch {}
      if (already) { offlinePanel(); return; }     // reloaded once already: say so instead
      try { sessionStorage.setItem('webpi:reloaded', '1'); } catch {}
      flashTemp(T('reload_needed'), 'reload_needed');
      setTimeout(() => location.reload(), 900);
      return;
    }
    offlinePanel();                                 // no server at all: say it, offer a retry
  }).catch(() => offlinePanel());
}
// The chat window keeps whatever is on screen. The conversation is pi's, it is
// not stored here, and wiping it to print «offline» would destroy the one thing
// still useful on the screen — so this is drawn ONLY in an empty chat (no
// bubble, no divider, no top marker). A conversation that was open when the
// tunnel died stays exactly where it was.
function chatHasContent() { return !!chat.querySelector('.msg, .compactCard, .chatTop'); }
let offlineCard = null;
function offlinePanel() {
  if (chatHasContent()) return;
  if (offlineCard && offlineCard.isConnected) return;   // the redraw detached it: make a new one
  offlineCard = document.createElement('div');
  offlineCard.className = 'offNote';
  offlineCard.dataset.kind = 'offline_panel';
  const line = document.createElement('div');
  putLbl(line, 'offline_chat');
  const btn = document.createElement('button');
  putLbl(btn, 'offline_retry');
  // a soft retry, not a page reload: the composer and the draft survive it. The
  // 8s supervisor already rebuilds the link on its own, so this only has to ask
  // for the state and the history again; a link that is still dead is rebuilt now
  // rather than in up to 8s (and no redraw is scheduled: we are doing it here).
  btn.onclick = () => {
    if (offlineCard) { offlineCard.remove(); offlineCard = null; }
    if (sseStale()) superviseSSE(false, 'retry');
    sessionReady();
    refreshState();
  };
  offlineCard.appendChild(line);
  offlineCard.appendChild(btn);
  chat.appendChild(offlineCard);
  forceScroll();
}
function postCommand(cmd, handler) {
  if (!cmd.id) cmd.id = 'webpi-' + (++cmdId);
  if (handler) pending.set(cmd.id, handler);
  fetch('/api/command', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(cmd)
  }).then(r => r.json()).then(ack => {
    if (ack.error && handler) {           // server replied but refused (e.g. pi stopped)
      pending.delete(cmd.id);
      handler({success: false, error: ack.error, kind: 'refused'});
    } else if (handler) {
      // command responses arrive over SSE; if none arrives, the link died
      setTimeout(() => {
        if (!pending.has(cmd.id)) return;
        pending.delete(cmd.id);
        if (!cmd.__retried) {          // one honest retry: the answer may simply
          cmd.__retried = 1;           // have died with the link that carried it
          delete cmd.id;
          postCommand(cmd, handler);
          return;
        }
        handler({success: false, error: T('err_no_response'), kind: 'link'});
        // A command that never answered is NOT proof the link is dead — and the
        // timeout of a command sent during an outage often lands long after the
        // link came back, which is what left the bar saying «sem ligação» over a
        // healthy connection. Only the link itself may paint the link's state.
        if (sseStale()) setOffline(T('offline'));
        else warnTemp(T('err_no_response'), 'no_response');
      }, 15000);
    }
  }).catch(() => {                        // the POST never arrived (SSH tunnel closed)
    if (handler) handler({success: false, error: T('err_no_connection'), kind: 'link'});
    else pending.delete(cmd.id);
    setOffline(T('offline'));
  });
}

// ---------------------------------------------------------------- markdown
function renderMd(el, text) {
  if (window.marked && window.DOMPurify) {
    el.innerHTML = DOMPurify.sanitize(marked.parse(text));
    highlightBlocks(el);
    wrapTables(el);
    wrapPres(el);
  } else {
    el.textContent = text;
  }
}

// Highlight only fences whose language is explicit. highlightElement() would
// auto-detect an unlabelled block across every bundled grammar: expensive on
// every streaming delta, and likely to paint a diagram as the wrong language.
// DOMPurify has already sanitized marked's HTML; highlight.js escapes textContent
// again when it writes its own spans, so generated markup stays safe.
function highlightBlocks(el) {
  if (!window.hljs) return;
  for (const code of el.querySelectorAll('pre code')) {
    const langClass = [...code.classList].find(c => c.startsWith('language-'));
    if (!langClass) continue;
    const language = langClass.slice('language-'.length);
    if (window.hljs.getLanguage(language)) window.hljs.highlightElement(code);
  }
}

// A markdown table is the one block that CANNOT be wrapped into the bubble's width:
// squeezed, every column becomes a narrow strip of wrapped words and the row
// alignment the table exists for is gone (asked from a phone: «as tabelas ficam
// muito estreitas»). So the table gets a scroller of its own, the same pattern as
// `.md pre`: the wrapper owns the scroll, the table keeps its natural width. The
// wrapper is made here, after the sanitize, because marked writes the table itself
// and DOMPurify must never be asked to keep a wrapper we invented.
function wrapTables(el) {
  for (const t of el.querySelectorAll('table')) {
    const w = document.createElement('div');
    w.className = 'mdbox';
    const s = document.createElement('div');
    s.className = 'mdscroll';
    // the block's OWN parent, never `el`: markdown nests a fenced block or a table inside
    // a list item / a blockquote, and insertBefore wants a direct child of the node it is
    // called on. With `el` the call throws and the throw kills the whole redraw (see
    // HISTORY 2026-11-26: one such block in a 358-message history ate every turn after it).
    t.parentNode.insertBefore(w, t);
    w.appendChild(fadeBand('l'));
    w.appendChild(s);
    s.appendChild(t);
    w.appendChild(fadeBand('r'));
    markCodeCells(t);
    outPinX(s);
    // wrapPres has the same microtask for the same reason: before the bubble is in the
    // document the scroller reports clientWidth == 0, and a cap written from that number
    // would cap every column to zero.
    queueMicrotask(() => { if (t.isConnected) markMoreX(s); });
  }
}

// A cell whose WHOLE content is code is the one cell with no width cap: a path or an
// identifier is the reason the scroller exists, and breaking one in the middle is worse
// than scrolling to it (asked from a phone, 2026-11-29: «o que não for code quebra e só
// isentar se todo o conteúdo for code»). This is not expressible as a CSS selector: a cell
// of «texto `code`» has the <code> as its only ELEMENT child, so :only-child would exempt
// a cell that is mostly prose. A text node carrying words disqualifies the cell.
function markCodeCells(t) {
  for (const c of t.querySelectorAll('th, td')) {
    let code = 0, prose = false;
    for (const k of c.childNodes) {
      if (k.nodeType === 3) { if (k.data.trim()) prose = true; continue; }
      if (k.nodeType === 1 && k.tagName === 'CODE') { code++; continue; }
      prose = true; break;
    }
    c.classList.toggle('fullcode', code > 0 && !prose);
  }
}

// A code block is the other markdown block that cannot be wrapped into the bubble's
// width — but for the opposite reason of a table: what it draws MEANS something by
// sitting at a column: box-drawing diagrams, aligned columns, a diff. `pre-wrap` made a
// 3-line sketch into ~10 visual lines and destroyed it (the `tables` scenario measures it:
// 5 lines of code in a 390px window came out 241px tall with scrollWidth == clientWidth ==
// 311 — nothing to scroll, and 112px once it scrolls).
// So the <pre> scrolls sideways, and the «the line continues past here» cue is a SIBLING
// overlay exactly like the tool boxes': a sticky pseudo inside the scroller and a
// mask-image are both banned there, for the ghost-line bug on Android, and the ban applies
// here too. Wrapper invented after the sanitize (DOMPurify is never asked to keep a node
// we invented), and the wrapper is NOT rebuilt on a re-render: renderMd replaces
// innerHTML, so each paint brings fresh <pre> nodes and one wrapper each — the `tables`
// scenario is what proves they do not stack. Note that the wrapper makes the <pre> a
// GRANDCHILD of the markdown box, so every door that marks one asks for `.prebox > pre`,
// never `.md > pre`.
function wrapPres(el) {
  for (const p of el.querySelectorAll('pre')) {
    const w = document.createElement('div');
    w.className = 'prebox';
    p.parentNode.insertBefore(w, p);      // its OWN parent — see wrapTables for why
    w.appendChild(fadeBand('l'));         // what is already off to the LEFT
    w.appendChild(p);
    w.appendChild(fadeBand('r'));       // what is still to the RIGHT
    w.appendChild(copyChip(p));         // LAST, so it rides over the band, not under it
    outPinX(p);
    // Not measurable here: like the tool boxes (see the MutationObserver that marks
    // freshly added bubbles), a box measured before it is in the document reports
    // scrollWidth == clientWidth == 0. The microtask runs after the caller has appended
    // the bubble, and only marks a box that made it into the page.
    queueMicrotask(() => { if (p.isConnected) markMoreX(p); });
  }
}
// `fadeBand`, not `fade`: in a file this size a bare verb is a name somebody else
// will want tomorrow, and a silent collision here would be a rendering bug far away.
function fadeBand(which) {
  const i = document.createElement('i');
  i.className = 'tfade' + (which === 'l' ? ' l' : '');
  i.setAttribute('aria-hidden', 'true');          // the cue is chrome, never content
  return i;
}

// Two drawn glyphs, one button: the chip shows one, the other is the confirmation. Both
// drawn (never emoji), stroke="currentColor", and both obey the phase rule: scale exactly 1
// (viewBox side == the CSS size, 20) and with an ODD stroke-width of 1.5 every axis-aligned
// stroke centre sits at a HALF-UNIT offset from the viewBox ORIGIN (rect x/y 7.5/2.5 and
// 3.5/6.5). The copy glyph's ink box is centred by construction, not by eye: the ink spans
// x 2.75…17.25 and y 1.75…18.25, so the mark is not parked low inside its box.
const ICON_COPY = '<svg class="ic-copy" viewBox="0 0 20 20" width="20" height="20" fill="none' +
  '" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"' +
  ' aria-hidden="true"><rect x="7.5" y="2.5" width="9" height="11" rx="2"/>' +
  '<rect x="3.5" y="6.5" width="9" height="11" rx="2"/></svg>';
const ICON_DONE = '<svg class="ic-done" viewBox="0 0 20 20" width="20" height="20" fill="none' +
  '" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"' +
  ' aria-hidden="true"><path d="M4 10.5 8 14.5 16 5.5"/></svg>';

// A code block is the one thing in the chat a reader wants OUT of it, and until now the
// only door was the bubble's ⋯, which copies the WHOLE message — the block inside a wall of
// prose. The chip is a child of the WRAPPER, never of the <pre>: an absolutely positioned
// child of a scroller scrolls with it and would land in the middle of the block after one
// sideways drag. It costs no layout and no line — the block's geometry is untouched, which
// is what `tables` measures. pressAction, not onclick: on a phone the compatibility click
// arrives later and would fire the confirmation a second time (AGENTS, kebab rules).
function copyChip(pre) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'copycode';
  b.dataset.state = 'copy';
  b.innerHTML = ICON_COPY + ICON_DONE;
  ariaLbl(b, 'copy_block');            // a NAME in an attribute: relabelChat re-bakes it
  b.title = T('copy_block');
  pressAction(b, () => {
    copyText((pre.textContent || '').replace(/\n+$/, ''));
    b.dataset.state = 'done';
    ariaLbl(b, 'copied_block'); b.title = T('copied_block');
    clearTimeout(b.__back);
    b.__back = setTimeout(() => {      // the ✓ is a moment, not a state
      if (!b.isConnected) return;
      b.dataset.state = 'copy';
      ariaLbl(b, 'copy_block'); b.title = T('copy_block');
    }, 1600);
  });
  return b;
}

// ---------------------------------------------------------------- directory browser
// Where the reader NAVIGATED to is what they should land on: when the folder
// changes, the head of the directory panel («Diretórios») is lined up with the
// top edge of the panel, so the new list starts under the eyes and not somewhere
// in the middle of a long list of names (asked 2026-11-26, on the phone: the
// panel is scrolled by the time a deep folder is two taps away).
// It is deliberately NOT a rule inside browse() alone: browse() also redraws THE
// SAME folder (boot, and every /api/status answer), and there yanking the
// reader's scroll would spoil what they were already looking at. `fromUser` is
// set by the three doors that ARE a navigation — a folder row, «Ir»/Enter, and a
// folder just created.
async function browse(path, fromUser) {
  const d = await api('/api/browse' + (path ? '?path=' + encodeURIComponent(path) : ''));
  if (d.error) return flash(friendlyBrowseError(d.error));
  // The anchor the landing rules hang on: the «Diretório atual» caption's pixel on screen,
  // measured against the panel's top edge (so the header's own height never leaks into it).
  // Captured BEFORE anything is repainted, because loadSessions() repaints the sessions list
  // that sits ABOVE the section, and how far that moved the caption is only knowable against
  // this number (asked 2026-11-27: «certifica-te que a categoria "diretório atual" fica
  // exactamente ao mesmo píxel do ecrã, nem que para isso tenhas que fazer scroll à
  // janela»). It is the pixel, not the offset inside the content: the rule is literally «the
  // same pixel», so a scroll the reader made during the ~50 ms of the request is folded back
  // too — the window for that is shorter than one flick, and the caption not moving is the
  // whole point.
  const anchor = fromUser ? dirNowPixel() : null;
  currentDir = d.path;
  paintPath();
  saveState({ dir: d.path });
  const list = $('dirList');
  list.innerHTML = '';
  if (d.parent) list.appendChild(dirEntry('..', d.parent));
  for (const e of d.dirs) list.appendChild(dirEntry(e.name, e.path));
  // AWAITED, and the alignment comes after: the sessions list sits ABOVE the
  // directory section, so repainting it moves the caption we anchor on — and only after
  // the new folder is painted do we know how tall the new list is.
  await loadSessions(d.path);
  if (fromUser) revealDirPanel(anchor);
  // The star of the line and the stars of the folder rows both answer to «where are we now»
  // and to «which of these are yours»
  updateFavBtn(); markFavActive(); paintRowStars();
}
// The server's own refusals are English strings in a Portuguese interface, and a
// favourite that outlived its folder is exactly the case that meets one (the row
// stays so the reader can un-star it on a phone, so the refusal must be readable).
// The raw string stays in the console: the log and the console are the instrument.
const SRV_BROWSE_ERR = { 'nonexistent directory': 'srv_nonexistent',
                         'no permission': 'srv_permission' };
function friendlyBrowseError(err) {
  const key = SRV_BROWSE_ERR[String(err)];
  if (!key) return err;
  console.log('browse refused by the server: ' + err);
  return T(key);
}
// The landing rules, anchored on the «Diretório atual» caption (asked 2026-11-27, in place
// of the 2026-11-26 «line the panel up by its «Diretórios» head»: «vamos alinhar pelo
// diretório atual… o sidebar está sempre a fazer scroll para trás e para a frente»). Three
// rules, in this order, all measured AFTER the new folder is painted (only then is its
// height known) and against the panel's own window — the aside, in both tiers:
//   1. the caption is ABOVE the panel's top edge → bring it down to the edge;
//   2a. not above, and the new list does not fit under it → bring it to the edge;
//   2b. it all fits → the caption lands on the EXACT screen pixel it held before the
//       repaint, even if that means scrolling: the repaint above it (the sessions list of
//       the new folder) is what made the panel jump between two navigations.
// The screen pixel is captured in browse() (dirNowPixel) and is restored by putting the
// caption's content offset at `offset - anchor`; the browser's own clamp makes a state with
// no room land «as high as the panel can go», which the guard prints instead of pretending.
function dirNowPixel() {
  const cap = $('dirNowHead'), sc = $('sidebar');
  if (!cap || !sc) return null;
  const b = cap.getBoundingClientRect();
  if (b.height === 0) return null;      // the group is shut: nothing to anchor on
  return b.top - sc.getBoundingClientRect().top;
}
function revealDirPanel(anchor) {
  const cap = $('dirNowHead'), sc = $('sidebar'), list = $('dirList');
  if (!cap || !sc || !list) return;
  const edge = sc.getBoundingClientRect().top;
  const top = () => cap.getBoundingClientRect().top - edge;
  if (cap.getBoundingClientRect().height === 0) return;   // the group is shut: nothing to anchor on
  // What has to fit: the caption plus the list under it, both as PAINTED boxes. At the wide
  // tier #dirList is capped at 26vh and owns its own scrollbar, so its painted box is the
  // number that counts — 20 folders paint as ~5 rows («a altura deve reflectir os 5
  // visíveis, não os 20», 2026-11-27). Never rows × row height, never the list's
  // scrollHeight: either would make the wide tier align on every navigation.
  const cat = list.getBoundingClientRect().bottom - (top() + edge);
  if (top() < 0 || cat > sc.clientHeight) {
    // rules 1 and 2a: «alinha o topo da página por ela»
    sc.scrollTop += top();
    // The drawer's ✕ rides over the panel's TOP edge and its press beats anything under it
    // (the user's rule of 2026-11-27: priority is stacking order, not a reservation of
    // width), so the landing state must not park a CONTROL under the circle. What sits under
    // it after this alignment is no longer the path row — that row is above the caption now,
    // off the window — the CURRENT-FOLDER LINE is: it carries two controls (the path button and
    // the star) and it is the line the reader pressed to get here, so the first folder row
    // under it comes along. The caption is a heading (chrome, never a press target), so it may
    // ride under the circle. Only ever moves DOWN (less scroll), never below 0.
    const x = $('closeMenu'), first = $('curRow') || list.querySelector('.entry');
    if (x && first && getComputedStyle(x).display !== 'none') {
      const need = x.getBoundingClientRect().bottom + 6 - first.getBoundingClientRect().top;
      if (need > 0) sc.scrollTop = Math.max(0, sc.scrollTop - need);
    }
    return;
  }
  // rule 2b: everything fits under the caption, so nothing is gained by moving the reader —
  // but the sessions list ABOVE the section just changed height with the folder, and that
  // is the jitter being complained about. Put the pixel back.
  if (typeof anchor !== 'number') return;
  const off = top() + sc.scrollTop;              // the caption's offset inside the content
  const want = off - anchor;                     // the scroll that lands it on that pixel
  if (Math.abs(want - sc.scrollTop) > 0.5) sc.scrollTop = want;
}
function dirEntry(name, path) {
  const el = document.createElement('div');
  el.className = 'entry dirrow';
  el.dataset.path = path;
  // the name in a span of its own (ONE line, ellipsis — `.entry .nm`, the session-row rule:
  // a wrapped name makes the list a different height per row) so the star can never be read as
  // part of the name by textContent, and the whole path lives in the tooltip
  const nm = document.createElement('span');
  nm.className = 'nm';
  nm.textContent = '\ud83d\udcc1 ' + name;
  nm.title = path;
  el.appendChild(nm);
  el.onclick = () => browse(path, true);   // browsing does not close the drawer; only opening/creating a session does
  return el;
}
// The star of a folder row: the same star as the line above the list, CLONED from it (one
// owner of that geometry — the favourite rows already clone it the same way), never a retyped
// copy that can drift. It answers to `aria-pressed`, and the FILL hangs off that attribute, so
// the painted state and the state an AT announces are the same node.
function rowStar(path) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'rowstar';
  const src = $('favBtn') && $('favBtn').querySelector('svg');
  if (src) b.appendChild(src.cloneNode(true));
  pressAction(b, () => setFav(path, !isFav(path)));   // pressAction: the tap must never also
  return b;                                          // open the folder it sits in
}
// Paint the stars from the server's list (LAST_FAVS is the only truth). Called on every
// browse, every favourite change and every language swap — the NAME of the verb is chrome, so
// a swap re-derives it (an aria-label baked at build time keeps speaking the old language).
function paintRowStars() {
  const list = $('dirList');
  if (!list) return;
  for (const el of list.children) {
    const p = el.dataset.path;
    if (!p) continue;
    let b = el.querySelector('.rowstar');
    if (!b) { b = rowStar(p); el.appendChild(b); }
    const on = isFav(p);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    ariaLbl(b, on ? 'fav_remove' : 'fav_add');
    b.title = T(on ? 'fav_remove' : 'fav_add');
  }
}
// ── The current-folder line: a label that turns into the path editor on press ──
// (asked 2026-11-27: the «[path][Ir][★]» box under «Diretórios» was a FORM at the top of a
// LISTING; the path now lives as the first line of the folder list, and pressing it reveals
// the form for as long as it takes to type). The doors back out: Enter navigates, Esc, a press
// outside the row, or any navigation puts the label back.
let PATH_EDIT = false;
let PATH_BLUR = null;              // the outside-press listener, installed only while editing
function paintPath() {
  const btn = $('pathBtn'), txt = $('pathTxt');
  if (!btn || !txt) return;
  txt.textContent = currentDir || '';
  // the tooltip the reader asked for: the path, a gap, the verb. The aria-label is the same
  // two facts in one line (an AT cannot hear a blank line) — and the verb is chrome, so a
  // language swap re-bakes it here.
  const hint = T('path_tap');
  btn.title = (currentDir || '') + '\n\n(' + hint + ')';
  btn.setAttribute('aria-label', (currentDir || '') + ' \u2014 ' + hint);
}
function setPathEdit(on) {
  const row = $('curRow'), btn = $('pathBtn'), inp = $('pathInput'), go = $('goBtn');
  if (!row || !btn || !inp || !go) return;
  if (on) {
    if (PATH_EDIT) return;
    PATH_EDIT = true;
    inp.value = currentDir || '';
    btn.hidden = true; inp.hidden = false; go.hidden = false;
    row.classList.add('editing');
    inp.focus(); inp.select();          // the whole path is the thing you are replacing
    // a press anywhere outside the row puts the label back (capture, and pressAction stops
    // propagation on the elements it owns — a capture listener still sees it, so a press on
    // the row's own «Ir» cannot close the editor before its click arrives)
    PATH_BLUR = (e) => { if (!row.contains(e.target)) setPathEdit(false); };
    document.addEventListener('pointerdown', PATH_BLUR, true);
  } else if (PATH_EDIT) {
    PATH_EDIT = false;
    if (PATH_BLUR) document.removeEventListener('pointerdown', PATH_BLUR, true);
    PATH_BLUR = null;
    btn.hidden = false; inp.hidden = true; go.hidden = true;
    row.classList.remove('editing');
  }
}
function applyPathEdit() {                 // the «Ir» / Enter door
  const inp = $('pathInput');
  const p = inp ? inp.value : currentDir;
  setPathEdit(false);
  browse(p, true);                        // a navigation: one of the three reveal doors
}

// ══════════ Favourites: the folders the reader starred (server-side) ══════
// On the SERVER, in config.json, because it was asked for the same user across
// devices (2026-11-27): the phone and the laptop both reach THIS process, so one
// list is one list, where a localStorage list would be one per browser. It is not a
// secret and is not obfuscated: the trust boundary of this app IS the loopback bind,
// and a page that could read a browser store could call /api/browse and enumerate the
// disk anyway. A hand-editable file is the point — a list a human can open and fix.
// The page keeps NO second copy of the truth: LAST_FAVS is only what the last answer
// said, and the answer comes from /api/status (the poll every window already makes,
// which is how a star put on one device shows up on the others) or from our own POST.
let LAST_FAVS = [];              // the server's order; the server sorts and dedupes
let FAV_POST = false;            // one write at a time: two taps must not interleave
let FAV_GET = null;              // one poll in flight
const favKey = (list) => list.join('\n');    // «did the list move?» in one compare

function isFav(path) { return LAST_FAVS.some((p) => p === path); }

function adoptFavs(list) {
  if (!Array.isArray(list)) return;         // an older bridge says NOTHING (never empties)
  const next = list.filter((p) => typeof p === 'string' && p.trim());
  if (favKey(next) !== favKey(LAST_FAVS)) {  // never rebuild rows under the reader's finger
    LAST_FAVS = next;
    renderFavs();
  }
  updateFavBtn();
  paintRowStars();
}
function pollFavs() {
  if (FAV_GET) return FAV_GET;
  FAV_GET = api('/api/status')
    .then((st) => { FAV_GET = null; if (st && !st.error) adoptFavs(st.favs); })
    .catch(() => { FAV_GET = null; });
  return FAV_GET;
}
async function setFav(path, want) {
  if (FAV_POST || !path) return;
  FAV_POST = true;
  const d = await apiPost('/api/favs', { path, want });
  FAV_POST = false;
  if (d && Array.isArray(d.favs)) adoptFavs(d.favs);   // the answer IS the list, not a hint
  if (d && d.error) {
    // the server's cap and its refusals are chrome facts about an action, so they are
    // said in the page's language; the raw string goes to the console for the log trail
    const known = { 'too many favourites': T('fav_full', { max: 64 }) }[d.error];
    if (known) warnTemp(known); else warnTemp(T('fav_failed', { err: d.error }));
    console.log('favs refused by the server: ' + d.error);
    if (Array.isArray(d.favs)) adoptFavs(d.favs);      // resync what the refusal left behind
  }
}
function updateFavBtn() {
  const btn = $('favBtn');
  if (!btn) return;
  const on = isFav(currentDir);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  ariaLbl(btn, on ? 'fav_remove' : 'fav_add');          // a state-dependent verb: JS owns it
  btn.title = T(on ? 'fav_remove' : 'fav_add');
}
function favRow(path) {
  const el = document.createElement('div');
  el.className = 'entry fav';
  el.dataset.path = path;
  const star = document.createElement('i');
  star.className = 'favstar'; star.setAttribute('aria-hidden', 'true');
  // CLONED from the path row's own star: one owner of that geometry, never a retyped
  // copy that can drift from it
  const src = $('favBtn') && $('favBtn').querySelector('svg');
  if (src) star.appendChild(src.cloneNode(true));
  const nm = document.createElement('span');
  nm.className = 'nm'; nm.textContent = path;
  nm.title = path;                       // the whole path in the tooltip: one line on screen
  const del = document.createElement('button');
  del.className = 'favx'; del.type = 'button'; del.textContent = '✕';
  ariaLbl(del, 'fav_remove');
  pressAction(del, () => setFav(path, false));   // pointerdown + the swallowed compat click:
  el.appendChild(star);                          // a tap here must never also open the folder
  el.appendChild(nm);
  el.appendChild(del);
  el.onclick = () => browse(path, true);   // pressAction already keeps the ✕'s tap out of here
  return el;
}
function renderFavs() {
  const head = $('favsHead'), list = $('favList');
  if (!head || !list) return;
  const n = LAST_FAVS.length;
  $('favCount').textContent = n ? ` (${n})` : '';
  // no caption at all when there are none: chrome for a thing that never happened
  head.hidden = !n; list.hidden = !n;
  list.innerHTML = '';
  for (const p of LAST_FAVS) list.appendChild(favRow(p));
  markFavActive();
}
// Where you are is said by emphasis, never by renaming the row (the session rows'
// rule): no text change, because a row that changes width re-wraps a list the reader
// is scanning. aria-current says it out loud, because a hairline is not a name.
function markFavActive() {
  for (const el of ($('favList') ? $('favList').children : [])) {
    const on = el.dataset.path === currentDir;
    el.classList.toggle('live', on);
    if (on) el.setAttribute('aria-current', 'true'); else el.removeAttribute('aria-current');
  }
}
$('favBtn').onclick = () => setFav(currentDir, !isFav(currentDir));
renderFavs();                    // an empty list hides its own caption from the first paint
updateFavBtn();                  // and the star's NAME follows the stored language at boot
paintPath();                     // the current-folder line: its text, its tooltip, its name

let LAST_SESSIONS = { cwd: '', sessions: [] };   // cached: a language switch redraws without a fetch
async function loadSessions(cwd) {
  $('sessCount').textContent = '';               // a count of the PREVIOUS directory is a lie
  const d = await api('/api/sessions?cwd=' + encodeURIComponent(cwd));
  LAST_SESSIONS = { cwd, sessions: d.sessions || [] };
  renderSessions();
}
function renderSessions() {
  const { cwd, sessions } = LAST_SESSIONS;
  // The section head counts the rows it names: a list you cannot count at a glance
  // is a list you cannot trust. Baked here (the one producer of the rows), so a
  // delete, a new session and a language swap all re-derive the same number.
  // Nothing shown while empty: the list below already says «no sessions» honestly.
  $('sessCount').textContent = sessions.length ? ` (${sessions.length})` : '';
  // which directory this list is: the NAME under the heading that names the list, and
  // the whole path as its tooltip. Baked here with the count, because this is the one
  // producer of the rows and a directory that does not match the rows is a lie.
  const hd = $('hereDir');
  // the WHOLE path, not its last element: two projects called `webpi` are not the same
  // place, and the line that says where the list below lives should not make the reader
  // guess. If it does not fit it is cut with an ellipsis and the tooltip keeps the fact.
  hd.textContent = cwd;
  hd.title = cwd;
  const list = $('sessionList');
  list.innerHTML = '';
  if (!sessions.length) {
    list.innerHTML = `<em style="color:var(--muted)">${T('no_sessions')}</em>`;
    return;
  }
  for (const s of sessions) {
    const el = document.createElement('div');
    el.className = 'entry hassel';
    // ONE date formatter for the whole app (see fmtTs): the year only when the
    // date is not this year. Two formatters in one page is how «18/11 22:42» in a
    // list ends up next to «18/11/2026, 22:42:00» in the sidebar.
    const when = fmtTs(s.mtime * 1000);
    const title = s.name || s.firstMessage || T('no_title');
    // the name is ONE line and the overflow is an ellipsis (a wrapped name re-wraps the
    // whole list the reader is scanning, and «…push / hun h» is not a name). The full
    // words live in the span's own title — the ROW's title belongs to
    // markActiveSession(), so the two never fight.
    el.innerHTML = `<span class="nm" title="${esc(title)}">💬 ${esc(title)}</span>`
      + `<span class="sub">${esc(when)} · ${(s.size/1024).toFixed(0)} KB</span>`;
    el.dataset.path = s.path;                 // markActiveSession() matches on this
    el.onclick = () => launch(cwd, s.path);
    el.appendChild(delBtn(s, title));
    list.appendChild(el);
  }
  markActiveSession();
}

// The session the bridge is RUNNING gets a small emphasis in the list. It is a
// door of its own because `activeSession` changes without the list being redrawn
// (launch, stop, another window's session_changed) — and a full redraw would drop
// an armed in-place delete confirm. Never colour-only: the row also says it
// (aria-current + a tooltip we translate), because a hairline is not a name.
function markActiveSession() {
  for (const el of document.querySelectorAll('#sessionList .entry')) {
    const live = !!activeSession && el.dataset.path === activeSession;
    el.classList.toggle('live', live);
    if (live) { el.setAttribute('aria-current', 'true'); el.title = T('active_session'); }
    else { el.removeAttribute('aria-current'); el.removeAttribute('title'); }
  }
}
// --- deleting a session is destructive, so it asks IN PLACE (no blocking
// dialog: they are ugly, and on Android they stall the SSE feed). The first
// tap turns the row into a red confirm bar covering the row (so a slip of the
// finger cannot open it either); a second tap deletes; after a few seconds it
// falls back on its own.
const DEL_ARM_MS = 5000;
function delBtn(s, title) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'del';
  b.textContent = '🗑';
  b.title = T('del_session');
  b.setAttribute('aria-label', T('del_session'));
  let armed = false, timer = 0;
  const idle = () => {
    armed = false; clearTimeout(timer);
    b.classList.remove('armed');
    b.textContent = '🗑';
    b.title = T('del_session'); b.setAttribute('aria-label', T('del_session'));
  };
  b.onclick = async e => {
    e.stopPropagation();                     // opening the session is NOT what this tap means
    if (b.disabled) return;
    if (!armed) {
      armed = true;
      b.disabled = true; setTimeout(() => { b.disabled = false; }, 120);   // one tap per tick
      b.classList.add('armed');
      b.textContent = '🗑 ' + T(s.path === activeSession ? 'del_confirm_active' : 'del_confirm');
      timer = setTimeout(idle, DEL_ARM_MS);
      return;
    }
    idle(); b.textContent = '⏳'; b.disabled = true;
    if (s.path === activeSession) {          // claim the stop BEFORE the request lands:
      userStopped = true;                    // process_exit can arrive before this Promise does,
      saveState({ session: null });          // and auto-resume must not resurrect a dead file
    }
    const r = await apiPost('/api/delete_session', { path: s.path, force: true });
    b.disabled = false;
    if (r.error) {
      idle();
      const code = 'del_err_' + String(r.error).replace(/[^a-z]+/g, '_');
      return warnMsg(T('del_failed', { err: T(code) === code ? r.error : T(code) }));
    }
    LAST_SESSIONS.sessions = LAST_SESSIONS.sessions.filter(x => x.path !== s.path);
    if (loadState().session === s.path) saveState({ session: null });   // stale localStorage hint
    renderSessions();
    if (r.stopped) {
      activeSession = null;
      chat.innerHTML = '';                   // the bytes are gone: leaving them on screen would lie
      HIST_CARDS.clear(); HIST_ORPHANS.clear();
      flash(T('deleted_active', { title }));
    } else {
      flash(T('deleted', { title }));
    }
  };
  return b;
}

// ---------------------------------------------------------------- session
async function launch(cwd, session) {
  if (launchInFlight) return;   // double tap: a second launch would only kill
                                // the pi the first one just started
  launchInFlight = true; userStopped = false;
  // do not clear the chat here: the old one stays visible until the new
  // one is ready (atomic swap in the get_messages callback) — no blank screen
  sessionLoaded = false;
  chatDrawn = false;                 // nothing of the new session is drawn yet
  liveJoinedMid = false;             // a new session has not joined anything in flight
  liveStarts.clear(); liveMidBlock = false;
  LAST_COMP = null;                // the old session's compactions are not this one's fact
  liveMsgEls = [];
  liveAssistantEl = null; liveText = '';
  closeSidebar();
  const r = await apiPost('/api/launch', { cwd, session });
  launchInFlight = false;
  if (r.error) return flash(r.error);
  saveState({ cwd: r.cwd, session: r.sessionPath || null });
}
function sessionReady() {          // session launched and process alive
  function tryFocusInput() {
    // mouse/keyboard only: on mobile autofocus would summon the keyboard
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    const t = $('input');
    if (!t.disabled) t.focus();
  }
  sessionLoaded = true;
  postCommand({type: 'get_messages'}, r => {
    if (!r.success) {
      // kind 'link'  : the answer never came back at all — the chat would stay
      //                frozen on whatever is on screen, with a page that looks
      //                perfectly healthy. postCommand already retried once; what
      //                happens next turns on one question: is there a server at
      //                all (see offlineOrReload — reload when the page is the
      //                broken part, say so in the chat when there is nothing to
      //                reload into).
      // kind 'refused': pi is simply not running; a reload would only loop, the
      //                chat is redrawn when the session is launched anyway.
      if (r.kind === 'link') offlineOrReload();
      // no redraw is coming, so nothing may stay parked and no live line may be
      // gated off: the chat that is on screen is the chat the reader has
      chatDrawn = true;
      return;
    }
    const msgs = r.data?.messages || [];
    // real per-message durations, read from the JSONL (the inner timestamp is useless)
    const q = activeSession ? '?session=' + encodeURIComponent(activeSession)
              : activeCwd ? '?cwd=' + encodeURIComponent(activeCwd) : null;
    const timesP = q ? api('/api/session_times' + q).then(d => [d.times || [], d.tools || [],
                                                    d.compactions == null ? null : d.compactions])
                     : Promise.resolve([[], [], null]);
    timesP.catch(() => [[], [], null]).then(([times, tools, comp]) => {
      HIST_DUR = new Map(times);
      HIST_TOOLS = new Map(tools);
      // the count belongs to the FILE that was scanned, not to «whatever is open now»:
      // an answer about a session the reader already left must not paint a number here.
      LAST_COMP = comp == null ? null : { key: activeSession || activeCwd, n: comp };
      if (LAST_STATS) paintStats(LAST_STATS);   // the line already on screen gains its parenthesis
      // The reader's place, when they were mid-conversation (not pinned): a resync that
      // brings NOTHING new must not throw them to the bottom (asked 2026-12-12 — closing
      // the page mid-read and reopening scrolled «para baixo de tudo» anyway). The anchor
      // is the first bubble whose bottom is still in the window — the SAME anchor bulkSet
      // uses — kept as its index among .msg, because the wipe below destroys the element.
      const wasPinned = stickBottom;
      let anchorIdx = -1, anchorOff = 0;
      if (!wasPinned) {
        const crA = chat.getBoundingClientRect();
        const listA = [...chat.querySelectorAll('.msg')];
        for (let i = 0; i < listA.length; i++) {
          const b = listA[i].getBoundingClientRect();
          if (b.bottom > crA.top + 1) { anchorIdx = i; anchorOff = b.top - crA.top; break; }
        }
      }
      // «nothing new» = the same message list this chat was last drawn from. pi's history
      // is append-only, so a longer list or a different last message IS new content.
      const lastM = msgs.length ? msgs[msgs.length - 1] : null;
      const msgKey = (activeSession || activeCwd || '') + '|' + msgs.length + '|'
                   + (lastM ? (lastM.timestamp || 0) + ':' + (lastM.role || '') : '');
      const nothingNew = msgKey === LAST_MSG_KEY;
      LAST_MSG_KEY = msgKey;
      HIST_CARDS.clear(); HIST_ORPHANS.clear();   // ids must not cross sessions
      chat.innerHTML = '';
      // the wipe detached a busy line raised before the history arrived; take it out
      // here and re-raise it AFTER the redraw — these lines live UNDER the messages
      // (toolWatcher/syncLiveTail rely on the tail being reachable), and raising them
      // before the render parked them at the TOP of a redrawn chat (reported: «o
      // «a compactar» aparece no topo, depois reaparece o histórico»).
      if (busyEl) hideBusy();
      // one scroll for the whole redraw (see batchScroll): the per-bubble
      // smartScroll() is what made a 200-turn redraw cost 8.5s of layout
      batchScroll(() => {
        for (const m of msgs) renderMessage(m);
        setupFrontier(msgs.some(m => m.role === 'compactionSummary'));
        // the bubbles of the message pi is still writing are not in get_messages, so
        // the wipe above detached them (or they were never attached): back after the
        // history, in the order they were made, with the text that already arrived
        reattachLiveMsg();
      });
      chatDrawn = true;
      restoreAsked = false;          // a draw just happened: this page may ask once what
                                     // the answer already said (restoreLiveTurn). One owner:
                                     // the redraw, not launch/fullResync, so a retry of a
                                     // failed get_messages cannot spend the question.
      // Where the redraw lands: the bottom when the reader was pinned OR real new content
      // arrived (the normal chat behaviour); otherwise, when they were mid-conversation and
      // this draw carried the same history, the anchored bubble goes back where it was — a
      // resync must not become a jump. syncOpenBubbles runs after and re-opens the band at
      // wherever this left the scroll (it only re-pins when stickBottom, which is false here).
      if (wasPinned || !nothingNew || anchorIdx < 0) forceScroll();
      else {
        const elA = [...chat.querySelectorAll('.msg')][anchorIdx];
        if (elA) {
          const nowA = elA.getBoundingClientRect().top - chat.getBoundingClientRect().top;
          stickBottom = false;
          chat.scrollTop += (nowA - anchorOff);
        } else forceScroll();
      }
      // the redraw painted history closed: the tail bubble (and whatever is on
      // screen) goes back to the open look the live chat had, and a tool call
      // still waiting for its result goes back to running
      syncOpenBubbles();
      syncLiveTail();
      // …and only now the lines that describe the moment: the busy line (a mid-turn
      // reload: agent_start was broadcast to nobody, nothing replays it) and the 🗜
      // line (a compaction outlives the page that was open when it started). Both
      // were gated off while no history existed, which is what stops them appearing
      // alone above it.
      if (streaming) showBusy();
      syncCompactNotice();
      // and the part of the answer that exists only in the live stream: this page may
      // have been opened in the middle of it (see restoreLiveTurn)
      if (streaming) restoreLiveTurn();
      tryFocusInput();   // resumed chat: ready to type without tapping the field   // resumed chat: ready to type without tapping the field
    });
    // restore the session directory in the sidebar (from the running pi,
    // not storage). get_messages does NOT return cwd — the server's /api/status
    // is the one that knows where the bridge lives.
    api('/api/status').then(st => {
      pushAdopt(st && st.push);        // the row follows the server, whenever it
      if (!st.running || !st.cwd) return;
      saveState({ dir: st.cwd, cwd: st.cwd,
                  session: st.sessionPath || loadState().session || null });
      browse(st.cwd);
    }).catch(() => {});
  });
  refreshState();
  fetchModels();
  postCommand({type: 'get_commands'}, r => { if (r.success) commands = r.data.commands || []; });
}
function refreshState() {
  // the reader's folders come along with the state question: one more GET on a page
  // that is already asking what is true, and it is what makes a star put on another
  // device appear here (the server holds the list, the page never caches it)
  pollFavs();
  const sentAt = Date.now();     // when the poll left, for the staleness rule below
  postCommand({type: 'get_state'}, r => {
    if (!r.success) return;
    // the server just answered over that link, which is proof it lives: the bar
    // must go back to the truth here too, or a soft retry (the offline panel's
    // button) would leave «sem ligação» under a working app until the next SSE
    // greeting. No-op when the bar is not offline, so nothing else changes.
    clearOffline();
    const st = r.data;
    // A NEW session's file name is pi's own (timestamp + id) and pi knows it from the
    // first instant, while the bridge only ever saw what it passed to `pi --session`:
    // nothing. So the box that names the FILE stayed «(nova)» until the reader
    // reopened the session (asked 2026-11-26). get_state is the authority that
    // carries the path, and this answer is itself proof pi is running (the POST is
    // refused otherwise).
    // Only a session with NO identity yet adopts one: an identity the bridge chose
    // (the path it handed `--session`) is also the path the sidebar row carries, and
    // a spelling difference between the two would un-highlight the running row.
    // The file may not exist on disk yet — pi writes it at the first turn — and that
    // does not change the name, only when the sidebar gains a row to emphasise.
    if (!activeSession && st.sessionFile) {
      updateStatus(true, activeCwd || LAST_ST[1], st.sessionFile);
    }
    // re-sync the "running" state (possibly lost during an SSE reconnect)
    streaming = !!st.isStreaming;
    updateSendBtn();
    wakeHold(streaming);   // a reload mid-turn re-arms the lock from the state
    // a mid-turn page reload: agent_start was broadcast before this page
    // existed and nothing replays it, so the busy line must be re-raised
    // from the state itself — get_state knows the turn is still open
    if (streaming) showBusy(); else hideBusy();
    // the same authority for a tool call that is still running: the redraw may
    // have painted it as «interrompida» (no result in the file yet), and here is
    // where we learn the turn is open. Idempotent, and it also covers a redraw
    // that happened before this answer landed.
    if (streaming) syncLiveTail();
    // the same authority for the answer that is only in the live stream (a page opened
    // mid-turn learns it from the bridge's fold, not from the session file)
    if (streaming) restoreLiveTurn();
    // the same authority for the 🗜 line: a compaction that started while this
    // page did not exist must still announce itself, and one that finished while
    // it was gone must not leave a line standing for ever. The poll only speaks
    // when nothing newer happened here — an async answer can land AFTER an event
    // it knows nothing about (the wake-lock lesson), and then the event wins.
    if (sentAt >= compactEventAt) compacting = !!st.isCompacting;
    syncCompactNotice();
    const model = st.model ? (st.model.name || st.model.id) : '?';
    LAST_MODEL = model;
    $('statusText').textContent = `${T('pi_running')} · ${model}`;
    if (st.model) $('modelSel').value = st.model.provider + '/' + st.model.id;
    MODEL_INPUT = (st.model && st.model.input) || [];
    updateAttachUI();                       // 📎 follows the model's capabilities
    fillThinking([st.thinkingLevel || 'off']);
    postCommand({type: 'get_available_thinking_levels'}, r2 => {
      if (r2.success) { fillThinking(r2.data.levels); $('thinkSel').value = st.thinkingLevel || 'off'; }
    });
    fetchStats();
  });
}
function fetchStats() {
  const seq = ++statsSeq;
  postCommand({type: 'get_session_stats'}, r => {
    if (!r.success || seq < statsSeq) return;   // a newer question was asked: this answer is older
    LAST_STATS = r.data;                // the words here are chrome we draw: kept so a
    paintStats(LAST_STATS);             // language swap re-says them without asking pi
    $('modelSection').style.display = '';
  });
}
// the numbers about the session, in TWO lines: tokens on one, the context window on the
// other (asked 2025-11-26 — one line of «tokens: … out · contexto: 50.27732849121094% de
// 262.1k» is a wall no reader holds). Each line is its own node: the words come from the
// dictionary, and a literal newline inside a div would need white-space: pre-line to break.
function paintStats(d) {
  const t = (d && d.tokens) || {}, cu = (d && d.contextUsage) || {};
  const box = $('stats');
  box.textContent = '';
  const ctx = statLine('stats_context_lbl', 'stats_context_val',
                       { p: fmtPct(cu.percent), w: fmt(cu.contextWindow) });
  box.append(
    statLine('stats_tokens_lbl', 'stats_tokens_val', { i: fmt(t.input), o: fmt(t.output) }),
    ctx);
  // how many times this session has already been compacted, in parentheses after the window.
  // NO parenthesis when there are none: an empty bracket would be chrome for a thing that
  // never happened. The count is pi's fact (it comes from the file); the WORD is ours, so
  // PL() picks the form and a language swap re-says it — the swap already calls paintStats,
  // which is why this needs no data-lbl of its own.
  const c = LAST_COMP && LAST_COMP.key === (activeSession || activeCwd) ? LAST_COMP.n : 0;
  if (c > 0) ctx.append(' (', String(c), ' ', PL('compactions', c), ')');
}
// One line of the sidebar's numbers, as TWO nodes: the WORD is chrome (capital, and the
// app's one bold step) while the number is not. The space between them is a text node on
// purpose — without it the line copies as «Tokens:1.1M in».
function statLine(lblKey, valKey, vars) {
  const d = document.createElement('div');
  const l = document.createElement('span');
  l.className = 'slbl';
  l.textContent = T(lblKey);
  const v = document.createElement('span');
  v.textContent = T(valKey, vars);
  d.append(l, ' ', v);
  return d;
}
// a percentage is said with AT MOST two decimals, rounded (the same complaint: pi's own
// value carries eleven). A number that needs no decimals keeps none: 50.27732… is 50.28
// and 7 is 7. A tie on the third decimal is decided by the double that arrived, not
// invented here — so the guard asserts the unambiguous cases and the SHAPE, never a tie.
function fmtPct(v) {
  const n = Number(v);
  return v == null || !isFinite(n) ? '?' : String(Math.round(n * 100) / 100);
}
function fmt(n) { return n == null ? '?' : n >= 1000 ? (n/1000).toFixed(1) + 'k' : String(n); }

$('modelSel').onchange = () => {
  const [provider, ...rest] = $('modelSel').value.split('/');
  postCommand({type: 'set_model', provider, modelId: rest.join('/')}, r => {
    if (r.success) { flash(T('model_set', { name: r.data?.name || r.data?.id })); refreshState(); }
    else flash(T('model_error'));
  });
};

// The model list is pi's snapshot: asked once when the session is ready, and it only
// changes when a provider's credentials or the registered providers change (no RPC
// forces a re-scan). It is re-asked around the select itself: FOCUS prefetches, and
// the answer is applied when rebuilding is safe — now if the select is not focused,
// or held and applied on BLUR if the dropdown is open (rebuilding <option>s under an
// open popup can close it). The change guard in fillModels means an unchanged list
// never touches the DOM, so the common open costs nothing and disturbs nothing.
let modelsBusy = false;
let modelsHeld = null;
function fillModels(models) {
  const sel = $('modelSel');
  const want = models.map((m) => m.provider + '/' + m.id);
  const have = [...sel.options].map((o) => o.value);
  if (want.length === have.length && want.every((v, i) => v === have[i])) return;
  const keep = sel.value;
  sel.innerHTML = '';
  for (const m of models) {
    const o = document.createElement('option');
    o.value = m.provider + '/' + m.id;
    o.textContent = `${m.provider}/${m.id}`;
    sel.appendChild(o);
  }
  if (keep && want.includes(keep)) sel.value = keep;   // the selection survives a rebuild
}
function fetchModels() {
  if (modelsBusy) return;                       // one ask in flight is enough
  modelsBusy = true;
  postCommand({type: 'get_available_models'}, r => {
    modelsBusy = false;
    if (!r.success) return;
    const models = r.data.models || [];
    if (document.activeElement === $('modelSel')) { modelsHeld = models; return; }
    modelsHeld = null;
    fillModels(models);
  });
}
$('modelSel').addEventListener('focus', fetchModels);
$('modelSel').addEventListener('blur', () => {
  if (modelsHeld) { const held = modelsHeld; modelsHeld = null; fillModels(held); }
});
// reasoning open by default; store the preference
$('notifyDone').checked = localStorage.getItem('webpi:notify') !== '0';   // on by default
$('notifyDone').onchange = () => {
  localStorage.setItem('webpi:notify', $('notifyDone').checked ? '1' : '0');
  // one ask, only when it is useful: enabling the setting while browsing
  if ($('notifyDone').checked && 'Notification' in window && Notification.permission === 'default')
    Notification.requestPermission();
};
// re-shown after a lock screen? sweep our notification off the shelf — the
// app is on screen, the banner is stale the moment it is back
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (swReg && swReg.active) { try { swReg.active.postMessage('close-notes'); } catch (e) {} }
});

// Android Chrome FREEZES background pages (SSE delivery stops, so the end of
// a run is noticed only when the app is reopened). A live — inaudible — audio
// stream keeps the page exempt from the freezer while the bell is wanted.
let silence = null;
document.addEventListener('visibilitychange', () => {
  const want = document.hidden && $('notifyDone').checked;
  if (want && !silence) {
    try {
      const ac = ding.ac || (ding.ac = new (window.AudioContext || window.webkitAudioContext)());
      const o = ac.createOscillator(), g = ac.createGain();
      g.gain.value = 0.00001; o.frequency.value = 60;
      o.connect(g); g.connect(ac.destination); o.start();
      silence = () => { try { o.stop(); } catch (e) {} };
    } catch (e) {}
  } else if (!want && silence) { silence(); silence = null; }
});
// Chrome/Android bans `new Notification()` from a page when the SW path is
// expected — the only legal door is ServiceWorkerRegistration.showNotification.
// sw.js is registered at the root and does nothing else (no cache, no intercept).
let swReg = null;
// which worker and which offline cache THIS device really runs. The push's own
// ack cannot answer that: it needs the very link a push exists to replace, so in
// the one case worth knowing the ack never arrives (measured 2025-11-21: a bell
// showed, `push sent (201)` was logged, and not one `push ack` followed). The
// page has the link, so the page asks the worker and posts the answer — one line
// per load (and one when a worker swaps in), no UI, no new strings.
let WORKER_REV = null;
function reportWorkerRev() {
  try { swReg && swReg.active && swReg.active.postMessage('what-rev'); } catch (e) {}
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    const r = e.data && e.data.webpiRev;
    if (!r) return;
    WORKER_REV = r;
    // apiPost, not api(): a missed probe is not an offline verdict and must not
    // paint the status bar. The route is the worker's own /api/push_ack, which
    // keeps this a server-side restart-free change.
    apiPost('/api/push_ack', { at: `worker rev=${r.rev} shell=${r.shell} `
      + `cache=${r.cached}/${r.total} (asked by the page, client=${CLIENT_ID})` });
  });
  navigator.serviceWorker.addEventListener('controllerchange', reportWorkerRev);
}
if ('serviceWorker' in navigator)
  navigator.serviceWorker.register('/sw.js').then(r => { swReg = r; reportWorkerRev(); }).catch(() => {});
// and again once a worker is actually in control: on a first install register()
// resolves while the new worker is still installing (no .active yet), and that is
// exactly the load whose answer we want — it is the one that says whether this
// device got the new revision
navigator.serviceWorker.ready.then(() => setTimeout(reportWorkerRev, 300)).catch(() => {});
function notifyNow(body) {
  if (!swReg) return false;
  // ONE alert per settle per device: tell the worker we just rang here, so the
  // push riding the same agent_settled (it lands ~1s later) skips its banner.
  // The tag is shared with the worker's banner too, so even when the push
  // lands FIRST the local notification REPLACES it instead of stacking a
  // second row (measured: two banners in the same second — «O pi acabou de
  // responder» + «Resposta terminada»).
  try { swReg.active && swReg.active.postMessage('local-alert'); } catch (e) {}
  // cancel-then-show, same rule as the worker's showTurn: a same-tag replace is
  // an in-place update, and updates never pop
  const show = () => swReg.showNotification('webpi', { body, icon: '/static/icon-192.png',
        badge: '/static/badge-96.png', tag: 'webpi-answer', renotify: true });
  try {
    swReg.getNotifications({ tag: 'webpi-answer' })
      .then(ns => { ns.forEach(n => n.cancel()); return show(); })
      .catch(show);
    return true;
  } catch (e) { return show(); }
}
function ding() {
  if (!$('notifyDone').checked) return;
  try {   // tiny beep: no files, no libs, plain WebAudio
    // one shared context: closing the AudioContext mid-tail produces a
    // "pop" in some browsers — keep it alive and idle instead
    const ac = ding.ac || (ding.ac = new (window.AudioContext || window.webkitAudioContext)());
    if (ac.state === 'suspended') ac.resume();
    const o = ac.createOscillator(), g = ac.createGain();
    const t = ac.currentTime + .01;      // tiny delay: keep the ramps away from the event boundary
    o.frequency.setValueAtTime(880, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(.08, t + .03);
    g.gain.exponentialRampToValueAtTime(0.00008, t + .7);
    o.connect(g); g.connect(ac.destination); o.start(t); o.stop(t + .72);
  } catch (e) {}   // browsers block audio before the first interaction: stay silent
  // vibrate() never runs on hidden pages (spec), and Chrome ≥125 removed the
  // API outright — it exists but returns false. Trust the return value and
  // fall back to a native notification whenever vibration did not happen.
  let vibrated = false;
  if (!document.hidden && navigator.vibrate) {
    try { vibrated = navigator.vibrate([180, 100, 180]); } catch (e) {}
  }
  if (vibrated) {
    // the page itself just alerted THIS device (it is visible — vibrate only
    // runs then — and the buzz landed): mark the worker so the push riding the
    // same settle (~1s behind) stays banner-less. The push keeps its whole
    // reason to exist: a frozen or discarded renderer runs no ding() and never
    // sets the marker, so only it still relies on the push.
    try { swReg && swReg.active && swReg.active.postMessage('local-alert'); } catch (e) {}
  }
  if (!vibrated && 'Notification' in window && Notification.permission === 'granted')
    notifyNow(T('notif_ready'));
}
$('enterMode').value = localStorage.getItem('webpi:enterMode') || 'nl';
$('enterMode').onchange = () => {
  localStorage.setItem('webpi:enterMode', $('enterMode').value);
  setHintKeys();
  applyI18nStatic();
};
// the placeholder only LABELS the field (how Enter behaves is an explicit option
// in the sidebar, so repeating it there is noise), and it is ONE line because the
// field hugs it. The key chord therefore lives in the title/aria-label, and that
// key follows the Enter mode; the placeholder does not.
function setHintKeys() {
  $('input').dataset.i18nTt = $('enterMode').value === 'send' ? 'input_hint_send' : 'input_hint';
}
setHintKeys();
$('keepThink').checked = localStorage.getItem('webpi:keepThink') !== '0';
$('keepThink').onchange = () => localStorage.setItem('webpi:keepThink', $('keepThink').checked ? '1' : '0');
// the screen lock is real material for this app: a long turn with the phone on the
// desk used to end with the screen off and the page hidden (the reply then lands
// in a frozen renderer). No API => the row disappears, no nagging.
$('wakeChk').checked = localStorage.getItem('webpi:wakeLock') !== '0';   // on by default
if (!('wakeLock' in navigator)) $('wakeRow').hidden = true;
$('wakeChk').onchange = () => {
  localStorage.setItem('webpi:wakeLock', $('wakeChk').checked ? '1' : '0');
  wakeHold($('wakeChk').checked && streaming);   // switching it off must let go NOW
};

// --- web push -------------------------------------------------------------
// The bell above only rings *inside* the page, and Android freezes the renderer
// of a backgrounded PWA ~50s after you leave it (the socket lives, the pings are
// drained, no JS runs) — a push is the only thing the browser still delivers
// then, because it is delivered to the service worker. Whether this installation
// has it at all is the SERVER's call (config "push", off by default: it is the
// one outbound network request in the app), so the row only exists when
// /api/status says state 'on', and the VAPID public key comes from there too —
// nothing here is baked in and nothing here can turn it on by itself.
let PUSH_KEY = null;
function b64uBytes(s) {
  const pad = s + '='.repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(pad.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}
const swReady = () => swReg || (navigator.serviceWorker && navigator.serviceWorker.ready);
const withTimeout = (pr, ms, msg) => Promise.race([pr,
  new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
// the endpoint AND our language: the push banner is drawn by the worker on a
// device whose page is frozen (that is the whole reason a push exists), so the
// language has to be stored per endpoint while the page is awake — a global
// «last window that beat» would be another window's language, and the phone
// would answer in English forever
const pushPost = (path, sub) => {
  // the worker gets the pair too, and keeps it LOCALLY. Why the page has to hand
  // it over at all: the language of an endpoint used to come back only in the
  // push_ack REPLY, and that reply needs the very link that is down in the case a
  // push exists for — measured on the phone 2025-11-21: a Portuguese device
  // answered «pi has finished answering» with the tunnel down. The page HAS the
  // link at subscribe/resync/switch time, so it says it while it can.
  tellWorkerLang(path, sub && sub.endpoint);
  return apiPost(path, { endpoint: sub.endpoint, lang: LANG, c: CLIENT_ID });
};
function tellWorkerLang(path, ep) {
  if (!ep) return;
  try {
    if (!swReg || !swReg.active) return;      // the next resync tells it; no lie here
    if (path === '/api/unsubscribe') swReg.active.postMessage({ dropLang: { e: ep } });
    else swReg.active.postMessage({ setLang: { e: ep, lang: LANG } });
  } catch (e) {}
}
async function pushSync() {
  // a browser may hand out a NEW endpoint over time; re-posting what we have on
  // every load is what keeps the server's store from filling with dead addresses
  try {
    const reg = await swReady();
    const sub = reg && await reg.pushManager.getSubscription();
    $('pushChk').checked = !!sub;
    if (sub) await pushPost('/api/subscribe', sub);
  } catch (e) { /* the row stays unticked: no subscription, no lie */ }
}
$('pushChk').onchange = async () => {
  const box = $('pushChk');
  try {
    const reg = await swReady();
    if (box.checked) {
      // a browser with no push service (Chromium builds) never settles the
      // subscribe at all: without a timeout the box stays unticked and silent
      const sub = await withTimeout(
          reg.pushManager.subscribe({ userVisibleOnly: true,
                                      applicationServerKey: b64uBytes(PUSH_KEY) }),
          10000, T('push_timeout'));
      const r = await pushPost('/api/subscribe', sub);
      if (r.error) throw new Error(r.error);   // the server refused: say so, untick
      flash(T('push_ok'));
    } else {
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await sub.unsubscribe();
        await pushPost('/api/unsubscribe', sub);
      }
      flash(T('push_off'));
    }
  } catch (e) {
    // the toggle must not stay on a promise that failed: the checkbox is the
    // truth of the subscription, not of the wish
    box.checked = false;
    warnMsg(T('push_fail', { err: (e && e.message) || String(e) }));
  }
};
// the SERVER's verdict is the only thing that can make this row exist; split out
// as a named page global so tools/uitest.mjs can feed it both verdicts. It is
// called on every resync, not only at boot: an offline page now LOADS (the shell
// is cached), so a boot with the tunnel down used to hide the row for the rest of
// the visit, because the single request that decides it had failed. Same for
// PUSH_KEY, which the same reply carries.
function pushAdopt(p) {
  PUSH_KEY = (p && p.publicKey) || null;
  const want = !!(p && p.state === 'on' && PUSH_KEY
                  && 'PushManager' in window && 'serviceWorker' in navigator);
  const was = !$('pushRow').hidden;
  $('pushRow').hidden = !want;
  // pushSync only when the row has just appeared: it re-posts our subscription,
  // and a control that is already standing must not make the server re-store it
  // on every status reply
  if (want && !was) pushSync();
  return want;
}
api('/api/status').then(st => pushAdopt(st && st.push)).catch(() => { $('pushRow').hidden = true; });
const keepThinkOn = () => $('keepThink').checked;
function fillThinking(levels) {
  const sel = $('thinkSel');
  const cur = sel.value;
  sel.innerHTML = '';
  for (const l of levels) {
    const o = document.createElement('option');
    o.value = l; o.textContent = l;
    sel.appendChild(o);
  }
  sel.disabled = levels.length <= 1;
  if (cur && levels.includes(cur)) sel.value = cur;
}
$('thinkSel').onchange = () => {
  postCommand({type: 'set_thinking_level', level: $('thinkSel').value}, r => {
    if (!r.success) flash(T('reasoning_error'));
  });
};

let LAST_MODEL = null;   // the model half of the status line, so repainting it
                        // never loses the suffix (see updateStatus)
function updateStatus(running, cwd, sessionPath) {
  LAST_ST = [running, cwd, sessionPath];
  // the server just told us its state over this very link: that IS proof the link
  // lives, so an offline claim painted earlier must not survive it
  offlineShown = false;
  $('status').classList.toggle('on', !!running);
  $('statusText').textContent = running
    ? T('pi_running') + (LAST_MODEL ? ' · ' + LAST_MODEL : '')
    : T('pi_stopped');
  // the status text can be capped on desktop (it must never walk into the centered
  // nav chip — see the status max-width in app.css), so the whole line lives in the
  // title too: a cut model name stays readable
  $('statusText').title = $('statusText').textContent;
  // writing that text can move the header's right-hand group (a longer model name makes
  // .status wider), and a moved box with a stale sub-pixel offset is a glyph off the device
  // grid again — snap it here too, not only from the observers
  snapLiveBoxes();
  $('input').disabled = $('sendBtn').disabled = !running;
  $('abortBtn').disabled = !running;
  $('compactBtn').disabled = !running;
  $('stopBtn').disabled = !running;
  updateSendBtn();
  $('modelSection').style.display = running ? '' : 'none';
  $('stats').style.display = running ? '' : 'none';   // the stats moved out of that block
  if (!running) { streaming = false; wakeHold(false); }
  if (cwd) {
    activeCwd = cwd; activeSession = sessionPath || null;
    markActiveSession();          // the sidebar follows the truth without a redraw
    // This box names the FILE and nothing else: the directory moved out of it (asked
    // 2025-11-26: «no nome da sessão tira o directório. Mete o nome do directório, sem ser a
    // negrito, logo abaixo de «sessões neste diretório»») — it belongs to the list, whose rows
    // are exactly that directory's sessions, and renderSessions() paints it there. esc()
    // stays: this box was textContent once, and a file name with markup in it must not
    // become markup.
    $('activeInfo').innerHTML = sessionPath ? esc(sessionPath.split('/').pop())
                                            : `(${esc(T('new_file'))})`;
  }
}

// ---------------------------------------------------------------- chat
function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }

// --- per-bubble ⋯ menu: copy + (when applicable) tokens/tps ---
// One press, one action: the press registers a one-shot capture listener that eats whatever
// click that press produces, whenever it arrives (the two rules it must not break: AGENTS,
// "the kebab (⋯) and the bulk menu"). The old shape — a boolean + a 400ms window — lost on a
// busy page: Chromium's compatibility click can land MORE than 400ms after the finger, the
// flag had already expired, and the click ran the action a second time. Measured on the
// header's bulk glyph (pd:6 ck:6 open:5 hide:10, and a mutation log with the class 'show'
// appearing and vanishing in the same breath): the menu opened and closed itself, which reads
// as «the button does nothing».
function pressAction(el, fn) {
  let pending = null, armed = false;
  const drop = () => { if (pending) { window.removeEventListener('click', pending, true); pending = null; } };
  el.addEventListener('pointerdown', e => {
    // ONE press, one action (the door itself: AGENTS, "pressAction"). A touch tap can also
    // bring its COMPAT mouse sequence, and preventDefault on the touch pointerdown does not
    // stop it — only preventDefault on touchstart does, and this element has no touch
    // listener. Chromium sends that tail whenever it likes (measured: the header glyph's tap
    // toggled twice — open then shut — in 1 run of 3, and the next step then found a CLOSED
    // menu at x=-32). On a phone that is the same symptom the user reported on a mouse: the
    // menu appears and vanishes at once. The compat pointerdown is recognised by the one-shot
    // blocker the previous press's pointerup installed, so no time window is involved (the
    // banned boolean+400ms shape). The hole is narrow and self-healing: a real *mouse* press
    // inside that window (the click usually lands in <350ms, the blocker dies at 1200ms) is
    // ignored.
    if (pending && e.pointerType === 'mouse') return;
    e.stopPropagation();
    if (e.pointerType === 'touch') e.preventDefault();   // no ghost click, no drag-scroll
    armed = true;
    fn();
  });
  el.addEventListener('pointerup', () => {
    if (!armed) return;
    armed = false;
    drop();
    pending = (ev) => { ev.stopPropagation(); ev.preventDefault(); drop(); };
    window.addEventListener('click', pending, true);
    setTimeout(drop, 1200);
  });
  el.addEventListener('pointercancel', () => { armed = false; });
  el.addEventListener('click', e => { e.stopPropagation(); fn(); });   // keyboard (Enter/Space)
}

function hideKMenus() {
  document.querySelectorAll('.kmenu.show').forEach(m => m.classList.remove('show'));
  document.querySelectorAll('.kebab.open').forEach(b => b.classList.remove('open'));
  clearTimeout(bulkLeave);                          // a pending hover-close is over
  const bb = $('bulkBtn');                        // the header's menu closes with them
  if (bb) {
    bb.classList.remove('open'); bb.setAttribute('aria-expanded', 'false');
    // The position offset must OUTLIVE the fade. Dropping it here re-anchored the box to
    // the CSS `right: 0` while the panel was still on screen mid-fade — the «for one
    // frame it lines up with the icon's right side» the user reported on 2025-11-20. The
    // closed state IS the CSS anchor (the only one that cannot create horizontal overflow
    // with the menu shut), so the offset goes once the fade has actually landed, and only
    // if nothing re-opened the menu in between.
    const bm = $('bulkMenu');
    if (bm) {
      clearTimeout(bulkUnclamp);
      bulkUnclamp = setTimeout(() => {
        if (!bm.classList.contains('show')) {
          bm.style.left = ''; bm.style.right = ''; bm.style.top = '';
        }
      }, BULK_FADE_MS + 40);
    }
  }
}
function copyText(t) {
  if (navigator.clipboard) { navigator.clipboard.writeText(t).catch(() => fallbackCopy(t)); }
  else fallbackCopy(t);
  function fallbackCopy(t) {
    const ta = document.createElement('textarea');
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
}
document.addEventListener('click', e => {
  if (!e.target.closest('.kebab') && !e.target.closest('.kmenu') && !e.target.closest('#bulkBtn')) hideKMenus();
});
// The app's ONE date formatter: every door that prints a date (a nav row, a
// session row, the ⋯ menu, the lightbox strip) calls this, so they can never
// disagree — and there is exactly ONE rule, the same on every tier and in every
// list: a time alone for today, day/month + time inside this year, and day/month/
// year + time when the year is another one (decided 2026-11-23: the desktop list
// once asked for the whole date with the year, and that made one formatter print
// two different facts depending on the window width — the same complaint that
// started the rule, «the list and the sidebar disagree», comes back the moment a
// tier opts out. A rule that changes with the viewport is not one rule.)
function fmtTs(ts) {
  const d = new Date(ts), now = new Date();
  // no hardcoded locale: the times must not stay Portuguese when the page speaks
  // English (this function is the only formatter, so the rule is stated once)
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  // the year only earns its place when the date is not this year. Inside a list of
  // my own messages a four-digit year squeezes the words it is there to introduce
  // («18/11/2026 22:42» ate the excerpt on a 390px phone), and for anything the
  // reader is in the middle of it is noise; a row from ANOTHER year that does not
  // say which year is the opposite error, so the year stays exactly then. The
  // locale orders day/month — never hand-build the string.
  const date = d.getFullYear() !== now.getFullYear()
    ? d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit', year: 'numeric' })
    : d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' });
  if (d.toDateString() === now.toDateString()) return hm;
  return date + ' ' + hm;
}
function addKebab(el, getOpts) {
  const toggleMenu = () => { if (menu.classList.contains('show')) hideKMenus(); else show(); }
  const btn = document.createElement('button');
  btn.className = 'kebab'; btn.title = T('options'); btn.textContent = '⋯';
  // an AT user heard «⋯, button» — the glyph is not a name. ariaLbl also follows
  // a language swap (relabelChat), which the title alone never did.
  ariaLbl(btn, 'options');
  const menu = document.createElement('div');
  menu.className = 'kmenu';
  const show = () => {
    hideKMenus();
    const o = getOpts() || {};
    menu.innerHTML = '';
    const cp = document.createElement('button');
    cp.textContent = T('copy');
    cp.onclick = () => { copyText(o.copy ?? ''); cp.textContent = T('copied'); setTimeout(() => hideKMenus(), 650); };
    menu.appendChild(cp);
    const infos = [];
    if (o.time) infos.push('🕐 ' + fmtTs(o.time));
    if (o.usage) {
      const u = o.usage;
      let line = `⬆ ${fmt(u.input)} · ⬇ ${fmt(u.output)} · total ${fmt(u.totalTokens ?? (u.input + u.output))}`;
      if (u.cacheRead) line += ` · cache ${fmt(u.cacheRead)}`;
      const tb = o.tpsReasoning ? (u.reasoning ?? u.output) : u.output;
      if (o.durationMs > 250 && tb) line += ` · ${(tb / (o.durationMs / 1000)).toFixed(1)} tps`;
      infos.push(line);
    }
    if (o.info) infos.push(...(Array.isArray(o.info) ? o.info : [o.info]));
    for (const txt of infos) {
      const d = document.createElement('div');
      d.className = 'kinfo'; d.textContent = txt;
      menu.appendChild(d);
    }
    menu.classList.add('show'); btn.classList.add('open');
  };
;
  // Act on the PRESS. On touch the click arrives ~300ms after the finger, and if
  // the feed scrolled in between, that click lands on whatever is now under the
  // old point (usually the header → the bubble toggles and the menu never opens).
  // That is why the ⋯ used to open "only when it felt like it".
  pressAction(btn, toggleMenu);              // press for touch, click for the rest
  if (window.matchMedia('(hover: hover)').matches) {
    btn.addEventListener('mouseenter', show);          // desktop: hover chega
    el.addEventListener('mouseleave', () => setTimeout(() => {
      if (!el.querySelector('.kebab:hover') && !el.querySelector('.kmenu:hover')) hideKMenus();
    }, 150));                                          // small grace window to slide the pointer into the menu
  }
  // kebab and menu live inside the bubble's sticky header so they ride the
  // pin; header-less bubbles (short warn/system) keep them on the bubble.
  const host = el.querySelector('.who') || el.querySelector('details > summary') || el;
  host.appendChild(btn); host.appendChild(menu);
}

function addMsg(cls, who, text) {
  const el = document.createElement('div');
  el.className = 'msg ' + cls;
  el.innerHTML = `<div class="who"></div>` + esc(text);
  el.querySelector('.who').textContent = who;
  chat.appendChild(el);
  smartScroll();
  return el;
}
// Sticky plate extents: a pinned header's page-coloured plate must span the
// whole message list, otherwise bubbles aligned to the opposite side slide
// past it through the side gutter (the user→pi seam the eye catches). Each
// bubble learns how far it sits from the list edges via --extL/--extR.
function syncMsgExtents() {
  const r = chat.getBoundingClientRect();
  const cs = getComputedStyle(chat);
  const L = r.left + (parseFloat(cs.paddingLeft) || 0);
  // clientWidth/clientLeft exclude the vertical scrollbar: measuring to
  // getBoundingClientRect().right overshoots it and the extended plates
  // would themselves summon a horizontal scrollbar.
  const R = r.left + chat.clientLeft + chat.clientWidth - (parseFloat(cs.paddingRight) || 0);
  for (const m of chat.children) {
    if (!m.classList || !m.classList.contains('msg')) continue;
    const b = m.getBoundingClientRect();
    m.style.setProperty('--extL', Math.max(0, Math.round(b.left - L)) + 'px');
    m.style.setProperty('--extR', Math.max(0, Math.round(R - b.right)) + 'px');
  }
}
let extRaf = 0;
let uidSeq = 0;          // uidSeq: ariaName() hands out the <summary>'s name ids (only it)
const msgRO = new ResizeObserver(() => {     // any bubble resizing → resync all
  if (extRaf) return;
  extRaf = requestAnimationFrame(() => { extRaf = 0; syncMsgExtents(); });
});
new MutationObserver(ms => {                 // register freshly added bubbles,
                                            // release the ones that left
  for (const mo of ms) {
    for (const n of mo.addedNodes) {
      // whatever just lost its tail has to be re-judged: observe() only reports on
      // change, so unobserve first to force a fresh intersection report
      if (n.nodeType === 1 && n.previousElementSibling && n.previousElementSibling.__closeIfHidden) {
        const prev = n.previousElementSibling;
        toolWatcher.unobserve(prev); toolWatcher.observe(prev);
      }
      if (n.nodeType !== 1 || !n.classList || !n.classList.contains('msg')) continue;
      msgRO.observe(n);
      // a card measures its own output boxes before it is in the document, where
      // scrollHeight/clientHeight are both 0 — so the «lines below» fade was never
      // set at creation (a clipped command with no hint). Now that it has layout:
      n.querySelectorAll('.targs, .tres, .tdiff').forEach(markMore);
      n.querySelectorAll('.prebox > pre, .mdbox > .mdscroll').forEach(markMoreX);   // same reason, sideways
    }
    // ResizeObserver and IntersectionObserver hold STRONG references to their
    // targets: without unobserve, every bubble detached by a session swap
    // (chat.innerHTML = '') keeps its whole subtree alive forever
    for (const n of mo.removedNodes) {
      if (n.nodeType === 1 && n.classList && n.classList.contains('msg')) {
        msgRO.unobserve(n);
        toolWatcher.unobserve(n);
      }
    }
  }
  updateGalleryBtn();                        // images ride inside bubbles: recount
  updateNav();                               // the jump list follows the chat, never a cache
}).observe(chat, { childList: true });
// opening or closing a bubble changes each box's own height, so the fade has to
// be re-decided; twice because the slide animation is still laying out
chat.addEventListener('toggle', (e) => {
  const det = e.target;
  if (!det || det.tagName !== 'DETAILS') return;
  const go = () => { det.querySelectorAll('.targs, .tres, .tdiff').forEach(markMore);
    det.querySelectorAll('.prebox > pre, .mdbox > .mdscroll').forEach(markMoreX); };
  go(); setTimeout(go, 380);                 // ~SLIDE_MS, see slideBody
}, true);
window.addEventListener('resize', syncMsgExtents);

function addMsgMd(cls, who, text, whoKey) {
  const el = document.createElement('div');
  el.className = 'msg ' + cls;
  el.innerHTML = `<div class="who"></div><div class="md"></div>`;
  const w = el.querySelector('.who');
  if (whoKey) putLbl(w, whoKey); else w.textContent = who;
  renderMd(el.querySelector('.md'), text);
  chat.appendChild(el);
  smartScroll();
  return el;
}
function flash(text) { return addMsg('system', 'webpi', text); }
function warnMsg(text) { return addMsg('warn', 'webpi', text); }
// Lines that describe a MOMENT — the link is restarting, a session started, we
// are resuming — are not part of the conversation, and they used to pile up and
// sit under the chat forever. They fade out on their own, and a newer one of the
// same kind replaces the older ones instead of stacking.
let tempMsgs = [];
const TEMP_MSG_MS = 6000;
function tempMsg(cls, text, kind) {
  // The same moment asked for twice (the resume storm rebuilds the link more than
  // once) must not stack: while that line is still the newest thing in the chat
  // and its fade has not started, the countdown simply restarts. If anything
  // landed under it, it is a past fact and a fresh line is the honest answer.
  if (kind) {
    const last = chat.lastElementChild;
    if (last && last.dataset.kind === kind && !last.__gone) {
      fadeMsg(last, TEMP_MSG_MS);      // fadeMsg clears the pending timer itself
      return last;
    }
  }
  const el = addMsg(cls, 'webpi', text);
  if (kind) el.dataset.kind = kind;
  tempMsgs.push(el);
  fadeMsg(el, TEMP_MSG_MS);
  return el;
}
function flashTemp(text, kind) { return tempMsg('system', text, kind); }
function warnTemp(text, kind) { return tempMsg('warn', text, kind); }
function clearTempMsgs() { const gone = tempMsgs; tempMsgs = []; for (const el of gone) fadeMsg(el, 0); }
// the eye leaves first (opacity), then the box collapses, so the chat does not
// jump when the line finally goes away
function fadeMsg(el, delay) {
  if (!el) return;
  if (el.__fadeTimer) clearTimeout(el.__fadeTimer);   // a later "take it out now"
  const go = () => {                                  // wins over a pending timer
    el.__fadeTimer = 0;
    if (el.__gone || !el.isConnected) return;
    el.__gone = true;
    const h = el.getBoundingClientRect().height;
    el.style.transition = reduce ? 'none' : 'opacity .4s ease';
    el.style.opacity = '0';
    setTimeout(() => {
      if (!el.isConnected) return;
      el.style.overflow = 'hidden';
      el.style.maxHeight = h + 'px';
      el.style.transition = reduce ? 'none' : 'max-height .28s ease, margin-bottom .28s ease';
      el.style.marginBottom = '0px';
      requestAnimationFrame(() => { el.style.maxHeight = '0px'; });
      setTimeout(() => {
        if (!el.isConnected) return;
        el.remove();
        const i = tempMsgs.indexOf(el);      // the array is a registry of the
        if (i >= 0) tempMsgs.splice(i, 1);   // living ones, not a growth log
        smartScroll();                       // the page got shorter under the reader
        rollQuiet = performance.now();      // do not let the clamp re-arm the pin
      }, reduce ? 0 : 300);
    }, reduce ? 0 : 400);
  };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (delay > 0) el.__fadeTimer = setTimeout(go, delay); else go();
}

// "processing" indicator above the chat background, until the first real content
let busyEl = null;
let LAST_USAGE = null;   // usage from the last answer → approximate size of the next input
let busyT0 = 0, busyTimer = 0, busyPend = 0;
// showBusy NEVER paints immediately: it arms the line and content that
// arrives within the grace time calls the paint off. The line is re-raised
// while a turn is open (message_end / tool_execution_end / reload), and
// between messages of a fast turn that would make it wink on and off — the
// grace window is what turns those winks into nothing at all.
const BUSY_GRACE_MS = 350;
function showBusy() {
  if (busyEl || busyPend) return;
  // not before the first history draw of the session: the line would sit alone above
  // an empty chat and then have to be raised a second time. sessionReady raises it
  // again after the redraw, from get_state().isStreaming (the same authority).
  if (!chatDrawn) return;
  busyT0 = Date.now();          // the clock starts when we knew, not when it showed
  busyPend = setTimeout(() => {
    busyPend = 0;
    if (busyEl) return;
    busyEl = document.createElement('div');
    busyEl.className = 'busy';
    let det = '';
    if (LAST_USAGE) {
      // the token numbers ride in labelled spans filled right after the paint
      det = ' · <span class="bread"></span>' + (LAST_USAGE.cacheRead ? ' <span class="bcache"></span>' : '');
    }
    busyEl.innerHTML = `<span class="who">pi</span> <span class="bproc"></span><span class="dots"><span>.</span><span>.</span><span>.</span></span>` +
                       `<span class="bdet">${det} · <span class="busytime">0s</span></span>`;
    putLbl(busyEl.querySelector('.bproc'), 'processing');
    if (LAST_USAGE) {
      const u = LAST_USAGE;
      const inp = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
      putLbl(busyEl.querySelector('.bread'), 'reading', { n: fmt(inp) });
      if (u.cacheRead) putLbl(busyEl.querySelector('.bcache'), 'cached', { n: fmt(u.cacheRead) });
    }
    chat.appendChild(busyEl);
    smartScroll();
    clearInterval(busyTimer);
    busyTimer = setInterval(() => {
      if (!busyEl) { clearInterval(busyTimer); return; }
      const t = busyEl.querySelector('.busytime');
      if (t) t.textContent = fmtDur(Math.round((Date.now() - busyT0) / 1000));
    }, 1000);
  }, BUSY_GRACE_MS);
}
function hideBusy() {
  if (busyPend) { clearTimeout(busyPend); busyPend = 0; }   // the grace timer: cancel the paint
  if (busyEl) { busyEl.remove(); busyEl = null; }
  clearInterval(busyTimer);
}

// --- the screen wake lock lives ONLY inside the turn window -----------------
// Hold it while a reply is in flight, let go the moment it settles: that is the
// whole design, so an idle app costs nothing. Three facts drive it:
//   * the lock is only useful while the window is VISIBLE (the UA releases it the
//     moment the page hides) — it stops the screen timing out under a long turn,
//     which is what used to hide the page and freeze the renderer mid-reply;
//   * `streaming` (and get_state().isStreaming) is the authority on "turn open",
//     NOT the busy line: hideBusy() also fires when the first content appears,
//     while the turn is still open;
//   * a release event can come from the system, so re-ask while the turn is open
//     — bounded by wlRetry, because a policy denial would otherwise spin.
let wl = null, wlWanted = false, wlWarned = false, wlRetry = 0, wlPend = false;
function wakeMark(on) { const r = $('wakeRow'); if (r) r.classList.toggle('holding', !!on); }
function wakeHold(on) {
  wlWanted = !!on;
  if (!on) {
    if (wl) { try { wl.release(); } catch (e) { /* already gone: same outcome */ } wl = null; }
    wakeMark(false);
    return;
  }
  if (!$('wakeChk').checked || !('wakeLock' in navigator)) return;
  if (wl || wlPend || document.visibilityState !== 'visible') return;
  wlPend = true;
  navigator.wakeLock.request('screen').then((lock) => {
    wlPend = false;
    // a short turn can end while the request is still in flight (the test caught
    // exactly this): the sentinel would then land AFTER the release and hold the
    // screen for nothing. Same for a window that hid meanwhile, or for a second
    // concurrent request that would overwrite (and leak) the first lock.
    if (!wlWanted || document.visibilityState !== 'visible' || wl) {
      try { lock.release(); } catch (e) { /* nothing held, nothing to let go */ }
      return;
    }
    wl = lock; wlRetry = 0; wakeMark(true);
    lock.addEventListener('release', () => {
      wl = null; wakeMark(false);
      if (wlWanted && document.visibilityState === 'visible' && wlRetry < 3) {
        wlRetry++;
        setTimeout(() => { if (wlWanted) wakeHold(true); }, 1500);
      }
    });
  }).catch((err) => {
    wlPend = false;
    // refused or unsupported: one loud moment, then the rest of the app carries on
    if (!wlWarned) {
      wlWarned = true;
      warnTemp(T('wake_denied', { err: (err && err.name) ? err.name : String(err) }), 'wake_denied');
    }
  });
}

// clear all transient state and refetch history+state (guaranteed order)
function fullResync(msg, kind) {
  streaming = false; updateSendBtn(); wakeHold(false);
  dropChatSelection();          // the wipe may take the very bubbles a selection points into
  // the live MESSAGE is left alone on purpose: pi has no copy of it yet (it enters
  // get_messages only at message_end), so dropping it here is how a link blip used to
  // throw away the text already streamed. reattachLiveMsg() puts its bubbles back
  // after the redraw, in order; the dup rule in there is what drops them if the
  // message did finish inside the gap.
  liveStartTs = 0;
  // the wipe takes the running cards with it. Remember what each one had on
  // screen: the card the history redraw re-creates for the SAME call would
  // otherwise look blind for as long as that tool stays quiet (syncLiveTail
  // re-adopts it; pi's next partialResult replaces the text anyway).
  orphanOut.clear();
  for (const e of liveTools.values()) {
    if (e.done || !e.el.querySelector) continue;
    const t = e.el.querySelector('.tres');
    if (t && t.textContent) orphanOut.set(e.id, t.textContent);
  }
  // liveThinking is NOT cleared here: its bubbles belong to the message pi has not
  // finished (see above), and clearing the map would make the next thinking_delta
  // start a SECOND bubble beside the one this re-anchors.
  liveTools.clear(); liveBuild.clear(); runningExec.clear();
  completedIds.clear();
  sessionLoaded = false;
  chatDrawn = false;                 // the redraw that follows has not painted yet
  if (msg) flashTemp(msg, kind);
  sessionReady();
}

// --- tool cards: open while running, close when done ---
// each card has three states: 'initial' (automatic), 'user' (opened by the user,
// never auto-closes), 'closed'. In 'initial' the card closes when it leaves the
// visible chat window — pushed up by auto-scroll or scrolled away by the user.
// The tail bubble is what meets the reader when they come back to the bottom,
// so it is never auto-collapsed: arriving at a running tool that opens closed
// reads as a bug, not as tidiness.
const isTail = (el) => !!el && chat.lastElementChild === el;
const toolWatcher = new IntersectionObserver(items => {
  for (const it of items) {
    if (!it.isIntersecting && !isTail(it.target) && it.target.__closeIfHidden) it.target.__closeIfHidden();
  }
}, { root: chat, threshold: 0 });
const liveTools = new Map();   // toolCallId -> {id, el, done, name, args}
const liveBuild = new Map();   // contentIndex -> entry whose args are still being built
const runningExec = new Set(); // entries currently running (timer shown in the summary)
function fmtDur(total) {
  const d = Math.floor(total / 86400), h = Math.floor(total % 86400 / 3600),
        m = Math.floor(total % 3600 / 60), s = total % 60;
  if (d) return `${d}d${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}m`;
  if (h) return `${h}h${String(m).padStart(2, '0')}m${String(s).padStart(2, '0')}s`;
  if (m) return `${m}m${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}
setInterval(() => {
  for (const entry of runningExec) {
    if (entry.done || !entry.el.isConnected) { runningExec.delete(entry); continue; }
    const stat = entry.el.querySelector('.tstat');
    if (stat && stat.__statTail)
      stat.__statTail.textContent = ' ' + fmtDur(Math.floor((Date.now() - entry.execStart) / 1000));
  }
}, 1000);
const completedIds = new Set() // finished ids (prevents duplicates during SSE replay)
// `stat` is a recipe ({ key, vars, tail }) so the WORD survives a language swap;
// `name` is pi's own word (or 'resultado' below, which is ours and gets a label)
// The body of a tool card in ONE string. The live path writes it at creation;
// a history card that is born CLOSED writes nothing at all and gets it from
// materialize() on its first open. Measured on the 200-turn fixture, three
// alternating rounds each: 2000 fewer elements and 69 KB less serialized HTML,
// and the SAME time (median 1146ms vs 1151ms — empty elements are not what made
// the redraw slow), with the closed card byte-identical (200/200 at 37px either
// way) and the list's scrollHeight unchanged (143 539px both). So this is a
// memory/footprint win, NOT a speed one — do not sell it as speed.
// Two builders would drift; this is the only place the structure exists.
function bodySkeleton() {
  return '<div class="insep"></div>'
    + '<div class="tbox args"><i class="tfade up"></i><pre class="targs"></pre><i class="tfade"></i></div>'
    + '<div class="outsep"></div>'
    + '<div class="tbox res"><i class="tfade up"></i><pre class="tres"></pre><i class="tfade"></i></div>';
}

// The three kinds of collapsible bubble — a tool card, a history reasoning bubble, a live
// reasoning bubble — answer the same three questions, and the answers may not drift:
//   · may the automatic machinery still close this bubble behind the reader?
//   · what does the redraw's «you are on screen, open» do?
//   · what does a human verb from the header's menu do?
// Only two facts genuinely differ per kind, and both are passed in: `paint`, the lazy body's
// door (a bubble born live has no lazy body — its .md was painted as it streamed), and
// `noAutoClose`, the option that forbids the automatic world entirely («💭 raciocínio sempre
// visível»). The human claim is ONE flag for every kind: `det.__user`, set by the central
// summary-click interception and by `__bulk`. Rules: AGENTS, "a redraw re-opens what the live
// chat had open" and "a bulk change is human intent"; the caller of __closeIfHidden is
// toolWatcher, which never closes the tail bubble.
function bubbleDoors(el, det, { paint, noAutoClose = () => false } = {}) {
  el.__closeIfHidden = () => { if (!det.__user && !noAutoClose()) det.open = false; };
  el.__openAuto = () => {
    if (det.__user || noAutoClose()) return;        // claimed by the reader, or never automatic
    if (paint) paint();                             // real height before anything measures
    det.open = true;
    toolWatcher.observe(el);                        // re-joins the automatic world
  };
  el.__bulk = (want) => {
    det.__user = true;                              // human intent, for good
    if (paint) paint();                             // repaints boxes: a selection inside one
    det.open = want;                                // would now point at detached text nodes
    dropChatSelection();
    if (want) toolWatcher.observe(el); else toolWatcher.unobserve(el);
  };
}

function toolCard(name, args, open, stat, nameKey, lazy, toolId) {
  const el = document.createElement('div');
  el.className = 'msg tool';
  if (toolId) el.__toolId = toolId;   // reattachLiveMsg needs it: a parked live card whose
                                      // call the history already paints is the same run twice
  el.innerHTML = `<details ${open ? 'open' : ''}><summary><span class="ic" aria-hidden="true">🔧</span> <b></b> <span class="tstat"></span></summary><div class="dbody">${lazy ? '' : bodySkeleton()}</div></details>`;
  const b = el.querySelector('summary b');
  ariaName(el.querySelector('summary'), b, el.querySelector('.tstat'));
  if (nameKey) putLbl(b, nameKey, null, true); else b.textContent = name;
  if (!lazy) putLbl(el.querySelector('.outsep'), 'lbl_result', null, false, ':');
  setStat(el.querySelector('.tstat'), stat);
  // a lazy card has no boxes to pin yet (materialize pins them when it builds)
  if (!lazy) { outPin(el.querySelector('.targs')); outPin(el.querySelector('.tres')); }
  applyToolArgs(el, name, args);
  const det = el.querySelector('details');
  // The summary click is intercepted centrally (app.js slide machinery): it raises
  // det.__userIntent just before flipping .open, so a human-toggled card leaves the automatic
  // world for good (the flag is consumed here; the claim itself is det.__user).
  det.addEventListener('toggle', () => {
    if (det.__userIntent) det.__userIntent = false;
    if (!det.open) toolWatcher.unobserve(el);      // a closed card cannot leave the window;
  });                                             // __openAuto re-arms it on a later redraw
  bubbleDoors(el, det, { paint: () => materialize(el) });
  addKebab(el, () => {
    const bits = [];
    const df = el.querySelector('.tdiff'), ta = el.querySelector('.targs'), rs = el.querySelector('.tres');
    const en = el.__entry, a = (en && en.args) || {}, nm = (en && en.name) || '';
    const time = (en && en.ts) || el.__ts || null;
    // copy never hands over a clipped body: for write the file lives in args,
    // the result lives in __fullResult, whatever the visible window shows
    if (df) bits.push(df.innerText);
    else if (nm === 'write' && typeof a.content === 'string') bits.push(T('lbl_content') + ':' + '\n' + a.content);
    else {
      // the body of a history card may never have been painted (lazy): the ⋯
      // answers from the DATA, never from the empty box it did not paint
      const txt = (ta && ta.textContent) || (SHELL_TOOLS.has(nm) && typeof a.command === 'string'
        ? a.command : Object.keys(a).length ? JSON.stringify(a, null, 1) : '');
      if (txt) bits.push((el.__lbl ? T('lbl_' + el.__lbl.kind) + ':' : T('args_label')) + '\n' + txt);
    }
    if (rs) bits.push(T('result_label') + '\n' + (el.__fullResult ?? rs.textContent));
    // line stats read the FULL text, not the visible window of a capped box
    const full = el.__fullResult ?? (rs ? rs.textContent : '');
    const out = full ? full.split('\n').filter(x => x.trim()).length : 0;
    const infos = [];
    if (en && en.durationMs != null) {
      const ms = en.durationMs;
      infos.push('⏱ ' + (ms < 10000 ? (ms / 1000).toFixed(3) + 's' : fmtDur(Math.round(ms / 1000))));
    }
      if ((nm === 'edit' || nm === 'multiedit') && Array.isArray(a.edits) && window.Diff) {
        const s = diffLineStats(a.edits);
        const add = s.add, del = s.del;
      infos.push(`✏️ ${add} ${PL('line', add)} ${PL('added', add)}, ${del} ${PL('removed', del)}`);
    } else if (nm === 'write' && typeof a.content === 'string') {
      const n = a.content.split('\n').length;
      infos.push(`📝 ${n} ${PL('line', n)} ${PL('written', n)}`);
    } else if (nm === 'read' && out) {
      infos.push(`📖 ${out} ${PL('line', out)} ${PL('read', out)}`);
    } else if (nm === 'bash' && out) {
      infos.push(T('out_lines', { n: out, lines: PL('line', out) }));
    } else if (out && nm !== 'edit' && nm !== 'multiedit' && nm !== 'write') {
      infos.push(T('res_lines', { n: out, lines: PL('line', out) }));
    }
    return { copy: bits.join('\n\n'), info: infos.length ? infos : null, time };
  });
  if (open) toolWatcher.observe(el);
  // ALWAYS in the chat: toolCard is the factory of BOTH worlds — the history redraw
  // builds its cards here, and a redraw must never park its own output (a first
  // version of the parked-live rule landed on this function and the redraw printed
  // its 28 cards at the END of the chat, out of order, with every toolResult losing
  // the call it belongs to). The live path parks its card in makeToolEntry.
  chat.appendChild(el);
  smartScroll();
  return el;
}
// human-readable card body: diff for edit, file for write, JSON otherwise
// pi's bash tool takes { command, timeout? } (timeout in SECONDS). Rendering the
// args as JSON buried the command in quotes and \n escapes — a 20-line heredoc
// became one unreadable line. So the shell tools get the command itself, with
// real newlines, under a caption that says what it is.
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec']);
// tools whose args carry ONE long document. While the model types it there is no
// parsed object, and the raw fragment is JSON: the file arrived buried in quotes
// with every newline written as a literal «\n». Same cure as the shell tools —
// unescape the one string that is growing and put the caption on it.
const DOC_TOOLS = new Set(['write']);
// pi's edit tools take { path, edits: [{ oldText, newText }] }. The finished card is
// a real diff, but while the model types there is no array to diff, and the raw
// fragment is JSON — so the reader watched «{"path": "a.js", "edits": [{"oldText": "…»
// with every newline written as a literal \n (reported: «enquanto edita ele escreve o
// json; dá para ir mostrando já formatado?»). The draft is therefore WALKED as far as
// it goes and shown as two labelled blocks; the diff lands, as before, the moment the
// args are complete.
const EDIT_TOOLS = new Set(['edit', 'multiedit']);
// Walk the edits array of a fragment: one entry per object it has reached, each with
// the text of oldText/newText as far as it goes (an object whose braces have not
// closed is included — that is the one being typed). null when the array has not
// started: there is nothing honest to show yet.
function partialEdits(raw) {
  const i = raw.indexOf('"edits"');
  if (i < 0) return null;
  const open = raw.indexOf('[', i + 7);
  if (open < 0) return null;
  const out = [];
  let k = open + 1;
  while (k < raw.length) {
    while (k < raw.length && (isJsSpace(raw[k]) || raw[k] === ',')) k++;
    if (k >= raw.length || raw[k] !== '{') break;      // ']' or nothing readable: stop
    k++;
    const e = { oldText: '', newText: '' };
    let closed = false;
    while (k < raw.length) {
      while (k < raw.length && (isJsSpace(raw[k]) || raw[k] === ',')) k++;
      if (k >= raw.length) break;
      if (raw[k] === '}') { k++; closed = true; break; }
      if (raw[k] !== '"') break;                       // a key we cannot read
      const key = scanJsonString(raw, k);
      k = key.at;
      while (k < raw.length && isJsSpace(raw[k])) k++;
      if (raw[k] !== ':') break;
      k++;
      while (k < raw.length && isJsSpace(raw[k])) k++;
      if (raw[k] !== '"') break;                       // numbers/objects: not our shape
      const val = scanJsonString(raw, k);
      k = val.at;
      if (key.value === 'oldText') e.oldText = val.value;
      else if (key.value === 'newText') e.newText = val.value;
      if (!val.complete) break;                       // this value is still growing
    }
    out.push(e);
    if (!closed) break;                                // the entry being typed is the last
  }
  return out.length ? out : null;
}
// the live draft as text: the file, then which block is which. No diff colours yet —
// nothing is complete enough to diff — but no JSON, and the captions are ours so they
// follow the language while the blocks of text are pi's and never do
function editDraftText(raw) {
  const edits = partialEdits(raw);
  const path = partialString(raw, 'path');
  const lines = [];
  if (path) lines.push(FIELD_DOT + T('fld_path') + ': ' + path);
  if (edits) edits.forEach((e, i) => {
    // the number only earns its place once a second edit has started
    if (edits.length > 1) lines.push(FIELD_DOT + T('fld_edit_n', { n: i + 1 }) + ':');
    if (e.oldText !== '') lines.push(FIELD_DOT + T('fld_edit_old') + ':', e.oldText);
    if (e.newText !== '') lines.push(FIELD_DOT + T('fld_edit_new') + ':', e.newText);
  });
  return lines.length ? lines.join('\n') : null;
}
// the one writer of the draft box (a live delta and a language swap both land here)
function paintEditDraft(el, raw) {
  const ta = el && el.querySelector('.targs');
  if (!ta) return false;
  const text = editDraftText(raw);
  if (text == null) return false;
  setOut(ta, tailClip(text, TAIL_CAP), true);
  cardLabel(el, 'edits');
  el.__draftRaw = raw;
  return true;
}
// a language swap while the draft is on screen: the captions follow, the blocks stay
// exactly as the model typed them, and the box keeps its own scroll place
function redrawEditDraft(el) {
  const ta = el && el.querySelector('.targs');
  if (!ta || !el.__draftRaw) return;
  const text = editDraftText(el.__draftRaw);
  if (text == null) return;
  const top = ta.scrollTop;
  setOut(ta, tailClip(text, TAIL_CAP), false);
  ta.scrollTop = top;
}
// A tool that takes nothing but scalars is not a document and not a command: a
// JSON object of three numbers is noise, a labelled list says the same thing in
// the reader's language. The table is the whole feature — one line per tool, in
// the order the rows read (verified against pi's own session files, not guessed:
// a read call carries path/offset/limit and nothing else).
// A tool that is NOT listed keeps its JSON on purpose: an unknown shape deserves
// the honest dump, not a guess at what its fields mean.
const FIELD_ARGS = {
  read: [['path', 'fld_path'], ['offset', 'fld_offset'], ['limit', 'fld_limit']],
};
// the floating dot a markdown list draws in this app — a hyphen sits on the
// baseline, a disc floats. The rows are TEXT in a monospace box, not markup: the
// ⋯ copy, the line stats and markMore then see exactly what the box shows.
const FIELD_DOT = '• ';
// null (meaning: fall back to JSON) when the tool is unknown, when it carries an
// argument the table does not know (an arg must never vanish quietly just because
// the pretty list has no row for it), or when nothing would be shown.
function fieldLines(name, args) {
  const spec = FIELD_ARGS[name];
  if (!spec || typeof args !== 'object') return null;
  const known = new Set(spec.map(([k]) => k));
  for (const k in args) if (!known.has(k)) return null;
  const rows = [];
  for (const [k, key] of spec) if (args[k] != null && args[k] !== '') rows.push([key, String(args[k])]);
  if (!rows.length) return null;
  return rowsText(rows);
}
// one monospace column: the values start at the same character in every row, and the
// padding is real spaces so the copied text keeps the alignment too. r[0] is the label
// KEY, r[1] the value — padding the value's length instead is how every row came out
// with a single space and no column at all.
function rowsText(rows) {
  const w = rows.reduce((m, r) => Math.max(m, (T(r[0]) + ':').length), 0);
  return rows.map(([key, val]) => FIELD_DOT + (T(key) + ':').padEnd(w) + ' ' + val).join('\n');
}
// the TOP LEVEL of a half-typed flat args object: every key the fragment has reached and
// where its value starts. Strings are skipped with the same scanner that unescapes them,
// so a key written INSIDE a value is never mistaken for a key, and an unterminated
// string ends the walk (nothing after it is known yet).
function fragFields(raw) {
  const out = [];
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '{' || c === '[' || c === '}' || c === ']' || c === ',' || isJsSpace(c)) { i++; continue; }
    if (c !== '"') { i++; continue; }                    // a value we already walked past
    const k = scanJsonString(raw, i);
    if (!k.complete) break;                              // a key still being typed
    let j = k.at;
    while (j < raw.length && (isJsSpace(raw[j]) || raw[j] === ':')) j++;
    if (j >= raw.length) break;                          // no value yet
    out.push([k.value, j]);
    if (raw[j] === '"') { const v = scanJsonString(raw, j); if (!v.complete) break; i = v.at; }
    else { const m = /^(?:-?\d+(?:\.\d+)?|true|false|null)/.exec(raw.slice(j)); i = j + (m ? m[0].length : 1); }
  }
  return out;
}
// the same labelled list, while the args are still arriving: the rows appear as the
// values appear. Asked 2025-11-26 from a phone screenshot («read README.md / Argumentos:
// {"path": "..."} — não era suposto o read não mostrar o json?»): the finished card did
// become a list, but the STREAMING writer (toolcall_delta) was still pouring the raw
// fragment into the box, so a card whose args never completed kept the JSON.
// An argument the table does not know returns null (JSON stays): an argument may never
// vanish quietly just because the pretty list has no row for it.
function partialFields(name, raw) {
  const spec = FIELD_ARGS[name];
  if (!spec || !raw) return null;
  const known = new Map(spec);
  const seen = fragFields(raw);
  for (const [k] of seen) if (!known.has(k)) return null;
  const rows = [];
  for (const [k, at] of seen) {
    const key = known.get(k);
    if (key == null) continue;
    if (raw[at] === '"') { const v = scanJsonString(raw, at); if (v.value) rows.push([key, v.value]); }
    else { const d = /^-?\d+(?:\.\d+)?/.exec(raw.slice(at)); if (d) rows.push([key, d[0]]); }
  }
  return rows.length ? rowsText(rows) : null;
}
// the one writer of the draft box (a live delta and a language swap both land here), and
// it keeps the box's own scroll pin: a swap is chrome moving, not the reader scrolling.
function paintFieldsDraft(el, name, raw) {
  const text = partialFields(name, raw);
  if (text == null) return false;
  const ta = el.querySelector('.targs');
  if (!ta) return false;
  el.__draftFields = { name, raw };
  setOut(ta, tailClip(text, TAIL_CAP), true);
  cardLabel(el, 'args');
  return true;
}
function redrawFieldsDraft(el) {
  const d = el && el.__draftFields;
  const ta = el && el.querySelector('.targs');
  if (!d || !ta) return;
  const text = partialFields(d.name, d.raw);
  if (text == null) return;
  const top = ta.scrollTop;
  ta.textContent = text;
  ta.scrollTop = top;
  markMore(ta);
}
// a language swap is chrome moving, not the reader: re-derive the words from the
// args we kept, and hand the box back the scroll position it had
function refields(el) {
  const ta = el && el.querySelector('.targs');
  if (!ta || !el.__fields) return;
  const text = fieldLines(el.__fields.name, el.__fields.args);
  if (text == null) return;
  const top = ta.scrollTop;
  ta.textContent = text;
  ta.scrollTop = top;
  markMore(ta);
}
function fmtTimeout(sec) {
  const v = Math.round(Number(sec));
  if (!isFinite(v) || v <= 0) return null;
  if (v < 60) return v + 's';
  const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), r = v % 60;
  // 300s reads as "5m", not "5m00s" — the zero adds nothing to the reading
  return h ? h + 'h' + String(m).padStart(2, '0') + 'm' : m + 'm' + (r ? String(r).padStart(2, '0') + 's' : '');
}
// the caption above the first box. It is remembered on the card (el.__lbl) so a
// language swap can re-word it without knowing the tool again.
function cardLabel(el, kind, timeoutSec) {
  el.__lbl = { kind, timeoutSec };
  const src = el.querySelector('.targs, .tdiff');
  setCaption(el, !!src && !!(src.textContent || '').trim());
}
function applyToolArgs(el, name, args) {
  const targs = el.querySelector('.targs');
  if (args == null) return;
  if ((name === 'edit' || name === 'multiedit') && Array.isArray(args.edits) && window.Diff) {
    renderEditDiff(el, args.edits);
    delete el.__draftRaw;      // the diff owns the box now: a later swap must not draft over it
    cardLabel(el, 'edits');
  } else if (name === 'write' && typeof args.content === 'string') {
    // the whole file, from the top: this is a document, not a terminal
    targs.textContent = args.content.length > OUT_CAP ? fullClip(args.content, OUT_CAP) : args.content;
    targs.scrollTop = 0; markMore(targs); outPin(targs);
    cardLabel(el, 'content');
  } else if (SHELL_TOOLS.has(name) && typeof args.command === 'string') {
    targs.textContent = args.command.length > OUT_CAP ? fullClip(args.command, OUT_CAP) : args.command;
    targs.scrollTop = 0; markMore(targs); outPin(targs);
    cardLabel(el, 'command', args.timeout);
  } else {
    // a scalar-only tool becomes a labelled list; anything else keeps its JSON
    const fields = fieldLines(name, args);
    delete el.__draftFields;                  // the finished args own the box now
    if (fields != null) el.__fields = { name, args };
    else delete el.__fields;                    // a card that fell back to JSON must not be re-painted as rows
    targs.textContent = fields != null ? fields : JSON.stringify(args, null, 1);
    targs.scrollTop = 0; markMore(targs); outPin(targs);
    cardLabel(el, 'args');
  }
}
// a JSON string that starts at raw[i] (i points at the opening quote): the text as
// far as it goes, where the scan stopped, and whether the closing quote was reached.
// A half escape at the end of the fragment is NOT guessed — the scan stops there and
// the next delta supplies the rest.
const JSON_ESC = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', "'": "'" };
function scanJsonString(raw, i) {
  let out = '', k = i + 1;
  while (k < raw.length) {
    const c = raw[k];
    if (c === '"') return { value: out, at: k + 1, complete: true };
    if (c !== '\\') { out += c; k++; continue; }
    const n = raw[k + 1];
    if (n === undefined) break;                // half an escape: wait for the rest
    if (n === 'u') {
      const hex = raw.slice(k + 2, k + 6);
      if (hex.length < 4) break;
      const code = parseInt(hex, 16);
      if (!isFinite(code)) break;
      out += String.fromCharCode(code); k += 6;
    } else { out += JSON_ESC[n] ?? n; k += 2; }
  }
  return { value: out, at: k, complete: false };
}
function isJsSpace(c) { return c === ' ' || c === '\n' || c === '\t' || c === '\r'; }
// while the model is still typing the args there is no parsed object yet: pull
// the string one JSON key holds out of the fragment as far as it goes (and stop
// on a half escape instead of guessing), so the box already reads as prose.
function partialString(raw, key) {
  const needle = '"' + key + '"';
  const i = raw.indexOf(needle);
  if (i < 0) return null;
  const colon = raw.indexOf(':', i + needle.length);
  if (colon < 0) return null;
  let k = colon + 1;
  while (k < raw.length && isJsSpace(raw[k])) k++;
  if (raw[k] !== '"') return null;
  return scanJsonString(raw, k).value;
}
function partialCommand(raw) { return partialString(raw, 'command'); }
function partialTimeout(raw) {
  const m = /"timeout"\s*:\s*(\d+(?:\.\d+)?)/.exec(raw);
  return m ? Number(m[1]) : null;
}
// edit line stats: diff chunks without a trailing newline count as one line
// (otherwise swapping one line for another would show +0/−0)
function diffLineStats(edits) {
  let add = 0, del = 0;
  for (const e of edits) {
    for (const p of Diff.diffLines(String(e.oldText ?? ''), String(e.newText ?? ''))) {
      const v = p.value;
      if (!v) continue;
      const n = (v.match(/\n/g) || []).length + (v.endsWith('\n') ? 0 : 1);
      if (p.added) add += n; else if (p.removed) del += n;
    }
  }
  return { add, del };
}
function renderEditDiff(el, edits) {
  let html = '';
  edits.forEach((e, i) => {
    if (edits.length > 1) html += `<div class="dhead">edit ${i + 1}</div>`;
    const parts = Diff.diffLines(String(e.oldText ?? ''), String(e.newText ?? ''));
    for (const p of parts) {
      const cls = p.added ? 'dadd' : p.removed ? 'ddel' : 'dctx';
      const sign = p.added ? '+' : p.removed ? '−' : ' ';
      const lines = p.value.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      html += `<pre class="${cls}">` + lines.map(l => esc(sign + ' ' + l)).join('\n') + '</pre>';
    }
  });
  el.querySelector('.targs').outerHTML = `<div class="tdiff">${html}</div>`;
  outPin(el.querySelector('.tdiff'));
  markMore(el.querySelector('.tdiff'));   // sets .hasargs and paints the caption
}
function makeToolEntry(id, name, args, open, stat) {
  if (completedIds.has(id) || liveTools.has(id)) return liveTools.get(id) || null;
  const el = toolCard(name, args, open, stat, null, false, id);
  // the live card is part of the message pi is still writing, which is NOT in
  // get_messages (measured with a real pi) — parked while no history has been drawn,
  // and the redraw either re-adopts it by id (renderMessage) or puts it back
  attachLive(el, false);   // toolCard hung it on the chat; this moves it, or parks it
  const entry = { id, el, done: false, name, args, ts: Date.now() };
  el.__entry = entry;
  liveTools.set(id, entry);
  return entry;
}
function toolLabel(entry) {
  const a = entry.args || {};
  const f = a.path || a.file_path || a.filePath || a.filename || a.file;
  let label = entry.name;
  if (f) label += ' ' + String(f).split('/').pop();
  else if (a.command) label += ' ' + String(a.command).trim().split('\n')[0].slice(0, 44);
  return label;
}
function markCompleted(id) {
  completedIds.add(id);
  if (completedIds.size > 600) completedIds.delete(completedIds.values().next().value);
}
function toolDone(entry, isError, durationMs, result) {
  if (!entry || entry.done) return;
  entry.done = true;
  entry.durationMs = durationMs;
  runningExec.delete(entry);
  markCompleted(entry.id);
  entry.el.querySelector('summary b').textContent = toolLabel(entry);
  setStat(entry.el.querySelector('.tstat'), { key: isError ? 'tool_error' : 'tool_ok',
    tail: durationMs != null ? ` · ${fmtDur(Math.round(durationMs / 1000))}` : '' });
  if (result !== undefined) {
    const box = entry.el.querySelector('.tres');
    const txt = toolResultText(result);
    entry.el.__fullResult = txt;              // ⋯ copy never loses text to the cap
    setOut(box, fullClip(txt, OUT_CAP), box.textContent.length > 0);
    smartScroll();                            // the result can change the height
  }
  // extra stats for edit/write
  const st = entry.el.querySelector('.tstat');
  if (entry.name === 'write' && typeof entry.args?.content === 'string') {
    addStatCount(st, '·', String(entry.args.content.split('\n').length), 'line',
                 entry.args.content.split('\n').length);
  } else if ((entry.name === 'edit' || entry.name === 'multiedit') && Array.isArray(entry.args?.edits) && window.Diff) {
    const s = diffLineStats(entry.args.edits);
    addStatCount(st, '·', `+${s.add} −${s.del}`, 'line', s.add + s.del);
  }
  // 'initial': stays open until done; from here it closes when out of view
  // visible (auto-scroll pushes it up, or the user scrolls away).
}
// ------------------------------------------------------- the header's bulk menu
// Four explicit verbs, never toggles: the state of a chat is genuinely MIXED (some
// cards open, some closed) and a label derived from it would lie half the time,
// while a toggle cannot even show the mix. The count line is what makes each verb
// read as progress instead of a guess — the same reason the pager counts the
// messages it is about to bring in.
let BULK_CAP = 400;        // (a let so the guard scenario can lower it and see the
                           // capped branch without building 400 bubbles)
                           // expanding MATERIALIZES bodies: measured +0.5s for a
                           // 100-turn fixture and it brings the memory back, so a
                           // huge session stops here and says so instead of hanging
function bulkBubbles(kind) {
  return [...chat.querySelectorAll(kind === 'tool' ? '.msg.tool' : '.msg.thinking')]
    .filter(e => e.__bulk && e.querySelector('details'));
}
function bulkSet(kind, open) {
  const list = bulkBubbles(kind);
  if (!list.length) return;
  // the reader's anchor: the first bubble whose bottom is still inside the window.
  // Changing every body moves the whole list under them; putting THAT bubble back
  // where it was is what makes this a view change instead of a jump.
  const cr = chat.getBoundingClientRect();
  let anchor = null, anchorOff = 0;
  for (const e of chat.children) {
    const b = e.getBoundingClientRect();
    if (b.bottom > cr.top + 1) { anchor = e; anchorOff = b.top - cr.top; break; }
  }
  const pinned = stickBottom;
  let changed = 0, capped = false;
  batchScroll(() => {                     // one scroll for the whole batch (the
    for (const el of list) {              // per-bubble smartScroll is what made a
      if (changed >= BULK_CAP) { capped = true; break; }
      // EVERY card in range is claimed, not only the ones that change: a bubble
      // that already looked the wanted way was still in the automatic world, and
      // leaving it there is how «expand all» quietly un-did itself five seconds
      // later, when the observer closed that one as it slid out of view.
      el.__bulk(open);                      // owns the observer registration too
      changed++;
    }
  });
  if (pinned) forceScroll();
  else if (anchor && anchor.isConnected) {
    const now = anchor.getBoundingClientRect().top - chat.getBoundingClientRect().top;
    stickBottom = false;
    chat.scrollTop += (now - anchorOff);
  }
  if (capped) flashTemp(T('bulk_capped', { cap: BULK_CAP, n: changed }), 'bulk');
  return changed;
}
function buildBulkMenu() {
  const menu = $('bulkMenu');
  menu.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'khead'; head.textContent = T('bulk_hdr');
  menu.appendChild(head);
  const cnt = document.createElement('div');
  cnt.className = 'kinfo';
  cnt.textContent = bulkCountText();
  menu.appendChild(cnt);
  menu.__cnt = cnt;                              // the live refresh writes THIS node
  // A verb row is [disclosure mark][family glyph][words], both marks aria-hidden (the anatomy
  // and the drawn-mark rules: AGENTS, "row anatomy" and "icons and drawn glyphs"; the marks
  // copy the bubble's own, sized from pixels measured on a real bubble). The mark is TWO parts
  // with a deliberate gap: a 1px line, 1px of daylight, then the arrow whose widest edge is
  // exactly as long as that line (asked 2025-11-21, replacing the filled-triangle-plus-offset-
  // outline version: too big, and its depth read as a smudge at this size). ▾ carries the line
  // ABOVE it (its widest edge is the top) and ▸ carries it to the LEFT — the user's `| >`. The
  // line is a stroked path with BUTT caps (a round cap would lengthen it and break the
  // equal-length rule); the arrow is a fill. The ink is centred in the box on BOTH axes (▾
  // spans y 1.5..9.5, ▸ x 1.5..9.5, box 0..11, so the centre is 5.5 either way) — the
  // complaint was that they sat high — and the arrows are ~1px smaller than the bubble's own
  // marker, as asked. Never rotate()/scaleY(-1): a second path set.
  const ART = { down:  ['M2 2h7',   'M2 3.5h7L5.5 9.5z'],       // line, arrow
                right: ['M2 2.5v6', 'M3.5 2.5v6l6-3z'] };
  const row = (key, fn, dir, fam) => {
    const b = document.createElement('button');
    b.className = 'brow ' + (fam === 'tool' ? 'fam-tool' : 'fam-think');
    const [line, arrow] = ART[dir];
    b.innerHTML = `<svg class="disc ${dir}" viewBox="0 0 11 11" width="11" height="11" aria-hidden="true">`
      + `<path d="${line}" fill="none" stroke="currentColor" stroke-width="1"></path>`
      + `<path d="${arrow}" fill="currentColor"></path></svg>`
      + `<span class="ic" aria-hidden="true">${fam === 'tool' ? '🔧' : '💭'}</span>`
      + `<span class="lbl"></span>`;
    b.querySelector('.lbl').textContent = T(key);
    b.onclick = () => { hideKMenus(); fn(); };
    menu.appendChild(b);
  };
  row('bulk_open_tools', () => bulkSet('tool', true), 'down', 'tool');
  row('bulk_close_tools', () => bulkSet('tool', false), 'right', 'tool');
  row('bulk_open_think', () => bulkSet('thinking', true), 'down', 'thinking');
  row('bulk_close_think', () => bulkSet('thinking', false), 'right', 'thinking');
  if (keepThinkOn()) {                       // the option and the verb can disagree:
    const k = document.createElement('div'); // say so instead of letting the reader
    k.className = 'kinfo'; k.textContent = T('bulk_think_opt');  // discover it later
    menu.appendChild(k);
  }
}
// The count line is LIVE. A menu left open while the agent works would otherwise keep
// showing the numbers of the moment it was built: tools appear, and the auto-close
// machinery shuts cards as they slide out of view, so «6 · 3 fechadas» becomes a number
// nobody asked for — the same class of lie as a label that keeps the old language. It
// writes the existing node only when the text actually moved (a language swap rebuilds
// the menu, so nothing else has to know about that).
function bulkCountText() {
  const t = bulkBubbles('tool'), r = bulkBubbles('thinking');
  const tClosed = t.filter(e => !e.querySelector('details').open).length;
  const rHid = r.filter(e => !e.querySelector('details').open).length;
  return `${PL('bulk_tool_n', t.length, { n: t.length })} · ${PL('bulk_closed', tClosed, { n: tClosed })}`
    + ` — ${PL('bulk_think_n', r.length, { n: r.length })} · ${PL('bulk_hidden', rHid, { n: rHid })}`;
}
function refreshBulkCount() {
  const menu = $('bulkMenu');
  if (!menu.classList.contains('show') || !menu.__cnt) return;   // closed: nothing to paint
  const txt = bulkCountText();
  if (txt !== menu.__cnt.textContent) menu.__cnt.textContent = txt;
}
// `open` is an ATTRIBUTE mutation — the chat's own childList observer would miss every
// collapse — so this is a second, dedicated observer and the chat's bookkeeping stays
// untouched. The callback is free when the menu is closed (it returns at once).
new MutationObserver(() => refreshBulkCount())
  .observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });

let bulkLeave = null;        // the 150ms close timer, running while the pointer is out
let bulkUnclamp = null;      // the deferred drop of the menu's position offset (see hideKMenus)
// The hover world, in the shape the user asked for on 2025-11-21, after two richer designs
// were tried and rejected (see the note on the wiring): a mouse opens the menu on the
// BUTTON's own area and nothing else, and it closes 150ms after the pointer is outside the
// button AND outside the popup. Nothing is pinned, no zone, no bridge, no intent delay.
const BULK_HOVER_CLOSE_MS = 150;
const BULK_FADE_MS = 130;    // == the CSS `.kmenu` fade (the `bulk` scenario ties them)
function openBulkMenu() {
  hideKMenus();                                   // closes the others, clears the timer
  // NB: no clearTimeout(bulkUnclamp) here on purpose. The deferred drop of the position
  // offset already refuses to touch a menu that is open again, and cancelling here can
  // STRAND the offsets — measured at 390/320px, where the compat mouse tail of a touch tap
  // re-enters the button, the pending drop gets cancelled, and a CLOSED panel keeps the
  // inline left of an old clamp instead of returning to its CSS `right: 0` anchor.
  const menu = $('bulkMenu'), btn = $('bulkBtn');
  buildBulkMenu();
  menu.classList.add('show');
  btn.classList.add('open'); btn.setAttribute('aria-expanded', 'true');
  // The panel is CENTRED on the glyph, and when that would push it off the window its
  // RIGHT edge is kept BULK_EDGE px from the window edge instead (and the left edge may
  // not go off the other side either). Asked 2025-11-20: with the icon near the right
  // edge of the window, a 236px panel LEFT-aligned to it hung off the window and had to
  // be clamped back, so it read as aligned to nothing at all. The offset is written
  // relative to the wrap (the glyph's box) as a whole pixel; the CLOSED state is anchored
  // by `right: 0` in CSS, which is the only anchor that cannot create horizontal overflow
  // while the menu is shut (see hideKMenus for why the offset is not dropped there).
  const EDGE = 8;
  const b = btn.getBoundingClientRect(), w = menu.getBoundingClientRect().width;
  let left = b.left + b.width / 2 - w / 2;
  left = Math.min(left, window.innerWidth - w - EDGE);
  left = Math.max(EDGE, left);
  // snapped to the DEVICE grid — the rule that removed the seam on the header glyph, and
  // the reason the daylight above is 8px and not 8.390625px: the header's flex row gives
  // the glyph a fractional left, and a fractional offset from a fractional anchor parks
  // the panel's 1px hairline across two device rows at DPR 1 (the nav popup's
  // translate(-50%,-50%) lesson, in the other direction).
  const px = 1 / (window.devicePixelRatio || 1);
  const snapped = Math.round(left / px) * px;
  menu.style.left = (snapped - b.left) + 'px';
  menu.style.right = 'auto';
  // the same for the TOP edge: CSS puts it at `calc(100% + 6px)` of a button whose height
  // the header's flex row left fractional, and at DPR 1 that measured 0.406px off the
  // grid — the panel's top hairline straddling two device rows is the same complaint the
  // user made about the left edge, one axis later.
  const wr = $('bulkWrap').getBoundingClientRect();
  menu.style.top = (Math.round((wr.bottom + 6) / px) * px - wr.top) + 'px';
}
// (a) THE GLYPH'S OWN BOX, ON THE DEVICE GRID — the half of the sharpness rule that
// coordinates inside the artwork cannot reach (asked 2025-11-21; the measurements live in
// index.html's comment: at DPR 1 the header's flex row hands this box a FRACTIONAL rect,
// measured left 1082.141 / top 9.594, so a 1px stroke lands wherever the rasterizer likes —
// measured coverage 0.65 on one vertical even after the artwork itself was put on the grid).
// The fix is the recipe openBulkMenu already uses for the panel: measure, then write a
// sub-pixel offset snapped to 1/devicePixelRatio — `snapLiveBoxes()` does it for the two
// boxes that carry artwork today (the bulk glyph's svg, via a RELATIVE offset on it, CSS
// `#bulkBtn svg { position: relative }`, and the nav chip, whose centring margins have to be
// mirrored). Never a transform: layout offsets the engine snaps to whole device pixels,
// composited ones it does not (the nav popup's hairline). The write changes no box size, so
// the observer that triggers it cannot loop.
function snapGrid(el, move) {
  if (!el) return;
  const b = el.getBoundingClientRect();
  if (!b.width || !b.height) return;          // a tier where it is not painted: nothing to snap
  el.__snapMove = el.__snapMove || { x: 0, y: 0 };
  const px = 1 / (window.devicePixelRatio || 1);
  // the step has to be one the engine can actually place: LayoutNG puts boxes at multiples
  // of 1/32 CSS px (the floor the bulk menu's clamp already respects), while a flex base can
  // sit finer (measured 15.0469px = a 3/64 step). An offset of 0.0156px is silently
  // re-rounded, and 0.156 px de dispositivo sobravam; writing a multiple of 1/32 leaves at
  // most half that step of error — which is what the guard allows (dpr/16 px de dispositivo).
  const NG = 1 / 32;
  // measure the BASE, not the box as it stands: the offset replaces the previous one, so a
  // second pass reading the already-moved rect would aim at (base + old move) and write a
  // correction for a position that no longer exists — that is why the first version never
  // converged (1082.20, then 1081.95, then 1082.20: one grid step of error every pass).
  const step = (v, prev) => {
    const base = v - prev;
    const d = Math.round((Math.round(base / px) * px - base) / NG) * NG;
    return Math.abs(d) < 1e-4 ? 0 : d;
  };
  const x = step(b.left, el.__snapMove.x), y = step(b.top, el.__snapMove.y);
  move(el, x, y);
  el.__snapMove = { x, y };
  // instrument, not debug print: when a glyph is soft on someone's screen the question is
  // "what did the snap see, and for which DPR" — this answers it from the page
  el.__snapLast = { base: [+(b.left - el.__snapMove.x).toFixed(4), +(b.top - el.__snapMove.y).toFixed(4)],
                    saw: [+b.left.toFixed(4), +b.top.toFixed(4)], dpr: window.devicePixelRatio,
                    px, wrote: [x, y], at: Date.now(), n: (el.__snapLast ? el.__snapLast.n : 0) + 1 };
}
// HOW each element is shifted, because the two are not the same arithmetic:
//  * a relative offset on a `position: relative` box moves it 1:1;
//  * the chip is centered absolutely (`left:0; right:0; top:0; bottom:0; margin:auto`), so a
//    `left` there is shared between its two auto margins and would move the pill by HALF the
//    amount — `right`, and `bottom` for the same reason, have to mirror it.
;
;
function snapLiveBoxes() {
  const moveCentered = (el, x, y) => {
    el.style.left = x ? x.toFixed(5) + 'px' : '';
    el.style.right = x ? (-x).toFixed(5) + 'px' : '';
    el.style.top = y ? y.toFixed(5) + 'px' : '';
    el.style.bottom = y ? (-y).toFixed(5) + 'px' : '';
  }
  const moveRelative = (el, x, y) => {
    el.style.left = x ? x.toFixed(5) + 'px' : '';
    el.style.top = y ? y.toFixed(5) + 'px' : '';
  }
  // the SVG, not the button and not the wrap: the wrap's box is what the header's placement
  // rules talk about, and a relative offset on it visibly moves the group (the 8px gap
  // between the icon and the status measured 9px after the first version of this). The svg
  // is the thing that carries the strokes, and offsetting IT inside the button changes no
  // box the header's geometry depends on.
  snapGrid(document.querySelector('#bulkBtn svg'), moveRelative);
  // The nav chip: its artwork is on the grid (the viewBox phase rule), but the pill is
  // centered by `margin:auto`, so its left edge is (window − width)/2 — a fraction for most
  // window widths (measured 547.875 at 1200px, DPR 1). That is why its two top edges sat in
  // different phases there («FASES DIFERENTES, pior 0,416», with each edge lit at only 0,81).
  snapGrid($('navBtn'), moveCentered);
}
function reSnapLiveBoxes() {
  // a relayout is not visible until the frame after the style change, and a ResizeObserver
  // callback runs BEFORE the paint of the very change that triggered it: measured, after
  // .status widened, the snap ran twice and each time saw the OLD box (111.4219) while the
  // next frame settled at 111.5156 — the offset was written for a layout that no longer
  // existed. Same shape as syncMsgExtents' double rAF: ask again after the frame is laid out.
  snapLiveBoxes();
  requestAnimationFrame(() => snapLiveBoxes());
}
(function wireLiveSnap() {
  snapLiveBoxes();
  // WHAT moves these boxes, and what an observer does NOT see: a ResizeObserver reports SIZE
  // changes, not POSITION changes. The bulk group's size is constant (22x22), so a longer
  // model name inside .status — which slides the whole group left — never fires an observer
  // on the wrap or on the header. It fires on `.status` itself (its box resizes), so that is
  // what gets observed; updateStatus() is the app's own point of writing that text and calls
  // this directly too. The chip is observed itself: its box changes size when the label
  // changes language, and changes from 0x0 to real when the tier/display flips — either way
  // the centring has to be re-aimed. Language swaps change every label's width, browser zoom
  // changes devicePixelRatio (resize fires there), and a header resize covers the rest.
  const ro = new ResizeObserver(reSnapLiveBoxes);
  ro.observe(document.querySelector('header'));
  ro.observe(document.querySelector('header .status'));
  ro.observe($('navBtn'));
  // …and any TEXT in the header, not only the status: this row's parts are sized by their
  // words, and the words arrive LATE — the h1 gets the model name only when /api/status
  // answers, and that write slides the whole group (measured: the box sat 0.203px away from
  // where the snap had aimed, because the name landed after the snap had run). Size observers
  // cannot see it: the group's height never changes and the icon's own box is a constant
  // 22x22 — a position change is exactly what a ResizeObserver does not report.
  // The menu inside the wrap is excluded: its count line rewrites while the menu is open,
  // which changes no geometry of this row and would fire this for nothing.
  const menu = $('bulkMenu');
  new MutationObserver((muts) => {
    for (const m of muts) {
      const t = m.target;
      if (menu && (t === menu || menu.contains(t))) continue;
      reSnapLiveBoxes();
      return;
    }
  }).observe(document.querySelector('header'), { childList: true, characterData: true, subtree: true });
  // updateStatus() is the app's own point of writing that text and calls this directly too
  // (a ResizeObserver callback runs before the frame that paints the new position — see
  // reSnapLiveBoxes). Browser zoom changes devicePixelRatio and does fire resize.
  window.addEventListener('resize', reSnapLiveBoxes);
})();

(function wireBulkBtn() {
  const btn = $('bulkBtn');            // the zone supervisor below does not need the wrap
  let bulkByMouse = false;             // who owns the open state: the mouse, or a press?
  const toggle = () => { bulkByMouse = false;   // a press is the finger's own act
    if ($('bulkMenu').classList.contains('show')) hideKMenus(); else openBulkMenu(); };
  pressAction(btn, toggle);
  // Opens on HOVER for a mouse only, and only on the button's own area (the rule and its
  // doors: AGENTS, "the kebab (⋯) and the bulk menu"; asked 2025-11-21, because hunting the
  // exact pixel of a 22px button every time is the annoying part of this design).
  // The gate is the event's pointerType, never a media query: a media query is a guess about
  // the device, and this headless Chromium reports `(hover: none)` in EVERY configuration, so
  // a path gated on it could never be exercised. A finger's hover must never open it: on a
  // phone the finger that lands on the glyph IS the press.
  // Why not pure CSS (`.hbwrap:hover #bulkMenu` + a 150ms `transition-delay` on the closed
  // state)? It would cover the open and the delayed close, but not the positioning the user
  // also asked for — centre the panel on the glyph, keep its right edge 8px off the window
  // when it does not fit, snap both edges to the device grid — which needs the glyph's rect;
  // and on touch `:hover` sticks to the tapped element, so the CSS open state would survive
  // a `hideKMenus()`. MEASURED by the `bulk` scenario (a real CDP touch tap): the tap's
  // COMPAT MOUSE TAIL re-enters the control ~500ms after the finger left and there is NO
  // `mousemove` in that sequence — which is how an "open on pointerenter" door let a menu the
  // user had just closed pop open again («fecha e abre-se sozinho»). The discriminator is the
  // MOVE, and ownership is its other half (`bulkByMouse`). No time windows anywhere.
  // Two richer designs were tried and both were wrong: a hover-INTENT delay plus a coordinate
  // ZONE around the glyph (it opened the menu while the pointer was over the chat's top edge,
  // and it was hard to reason about), and before that a CSS pseudo-element BRIDGE under the
  // glyph — whose behaviour depended on who won the hit test in that band: measured by the
  // user, entering that band from the SIDE fired `pointerenter` while entering the very same
  // band from BELOW did not.
  // The box test: the ::before halo extends the TOUCH target, never the hover area — the user
  // asked that hovering 8px under the glyph does nothing.
  const overOwnBox = (el, e) => {
    const r = el.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right &&
           e.clientY >= r.top && e.clientY <= r.bottom;
  };
  const armBulkClose = () => {
    if (bulkLeave) return;                       // already armed: do not restart the clock
    bulkLeave = setTimeout(() => { bulkLeave = null; hideKMenus(); }, BULK_HOVER_CLOSE_MS);
  };
  for (const el of [btn, $('bulkMenu')]) {
    el.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' || !overOwnBox(el, e)) return;   // a finger's hover is a
      bulkByMouse = true;                        // phantom; the mouse has taken the state over
      clearTimeout(bulkLeave); bulkLeave = null; // and cancels a close that is still pending
      if (!$('bulkMenu').classList.contains('show')) openBulkMenu();
    });
    el.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'mouse' || !bulkByMouse) return;  // touch pointers leave at
      armBulkClose();                           // touchend; a tail leave closes nothing
    });
  }
})();
document.addEventListener('keydown', e => { if (e.key === 'Escape') hideKMenus(); });

function closeAllTools() {
  for (const entry of liveTools.values()) {
    if (!entry.done) {
      entry.done = true;
      markCompleted(entry.id);
      if (!isTail(entry.el)) entry.el.querySelector('details').open = false;   // the tail stays open
    }
  }
}
// the last bubble of the CONVERSATION: the busy line, the fading notices and the
// 🗜 line live under the messages but are not messages, and a running tool has to
// be found underneath them (a resync mid-turn paints the busy line first).
function lastConv() {
  for (let el = chat.lastElementChild; el; el = el.previousElementSibling) {
    const c = el.classList;
    if (!c || !c.contains('msg') || el.dataset.kind) continue;
    if (c.contains('system') || c.contains('warn')) continue;   // our lines, not pi's
    if (c.contains('thinking') || c.contains('tool') || c.contains('assistant')
        || c.contains('user')) return el;
  }
  return null;
}
// History is born CLOSED, so a redraw delivered the one bubble the reader actually
// meets — the tail, often a tool still running — shut. One door after every redraw
// (the rule, the observer that takes the bubbles back, and what __user protects:
// AGENTS, "a redraw re-opens what the live chat had open").
// BOTTOM-UP is not a style, it is what makes the decisions stable: opening a bubble adds
// height BELOW every element still undecided. A top-down walk opened the first card in the
// band, pushed the two below it out of the band it was still measuring, and left those shut
// (reported: «uns no meio ficam colapsados e outros acima expandidos»). Each step measures
// fresh layout — the open materializes the body, so the height read is not the 37px of a
// shut card — and re-lands the pin before the next step.
function syncOpenBubbles() {
  const cr = chat.getBoundingClientRect();
  let opened = 0;
  for (let el = chat.lastElementChild; el; el = el.previousElementSibling) {
    const b = el.getBoundingClientRect();
    if (b.bottom <= cr.top + 1) break;              // above the band: nothing higher is on screen
    if (b.top >= cr.bottom - 1) continue;           // below it: not what the reader sees
    if (!el.__openAuto) continue;                   // no body to open; it still eats its band
    const det = el.querySelector('details');
    if (det && det.open) continue;                  // already open: nothing to decide
    el.__openAuto();                                // materialize + open, instant (programmatic)
    if (stickBottom) chat.scrollTop = chat.scrollHeight;   // measure the next one in the new geometry
    if (++opened >= 40) break;                      // a huge window over 37px cards must not paint hundreds
  }
  return opened;
}
// A tool call with no recorded duration is normally an interrupted run — but the
// file simply has not written the result of a tool that is STILL running, so the
// same fact reads the other way while a turn is open. `get_state().isStreaming`
// is the authority (the same one that re-raises the busy line and the 🗜 line after
// a wipe), and only the tail bubble can be that call: everything above it already
// has its result. Adopt the history card as the live entry, so the running tool
// keeps its own card — and the output that keeps arriving lands in it instead of
// opening a second bubble. The timer restarts at 0s: pi's RPC never says when a
// tool began and inventing a start time would lie (the busy line's rule).
function syncLiveTail() {
  const el = lastConv();
  if (!el || !el.classList.contains('tool')) return;
  const tid = el.__tid;
  if (tid == null) return;
  materialize(el);                         // it is about to be seen: paint its body
  const live = liveTools.get(tid);
  if (live) { if (!live.done && el.__openAuto) el.__openAuto(); return; }
  if (!streaming || el.dataset.interrupted == null || completedIds.has(tid)) return;
  const a = el.__entry || {};
  const entry = { id: tid, el, done: false, name: a.name || '', args: a.args || {},
                  ts: a.ts || null, execStart: Date.now() };
  el.__entry = entry;                    // the ⋯ menu reads name/args/ts here
  delete el.dataset.interrupted;         // it is running, not interrupted
  if (el.__openAuto) el.__openAuto();
  liveTools.set(tid, entry);
  runningExec.add(entry);
  setStat(el.querySelector('.tstat'), { key: 'running', tail: ' 0s' });
  const had = orphanOut.get(tid);
  if (had) {
    orphanOut.delete(tid);
    // what was on screen, not nothing: the box starts pinned to its newest line
    setOut(el.querySelector('.tres'), tailClip(had, TAIL_CAP), true);
  }
}
function toolResultText(r) {
  if (r == null) return '';
  const c = (typeof r === 'object' && r.content !== undefined) ? r.content : r;
  if (Array.isArray(c)) return c.map(p => p.text ?? '').join('\n');
  return typeof c === 'string' ? c : JSON.stringify(c, null, 1);
}

// --- tool output boxes -------------------------------------------------- //
// They are windows, not balloons. Uncapped, a long bash run or a written file
// stretches the bubble for thousands of px: the page grows faster than the
// bottom pin can follow, and the write's final swap (raw JSON -> the real file
// body) moved the bottom ~2000px away in one frame, stranding the reader in
// mid-file. So the box stops growing, scrolls on its own, and follows its own
// newest line while the tool runs. Measured before/after in the CDP harness.
const OUT_CAP = 20000;    // final result: this many chars live in the DOM
const TAIL_CAP = 6000;    // streaming window: the newest chars are the story
// pi's partialResult is "the latest partial result the tool supplied" — for
// bash that is a sliding window, so slicing its HEAD (the old code) made the
// visible text shift and the top vanish character by character. Keep the TAIL.
function tailClip(text, cap) {
  return text.length > cap ? '\u2026 ' + text.slice(-cap) : text;
}
// the finished result keeps its head (the start of a file/answer is what you
// read first) plus the newest tail, with the gap named instead of silent
function fullClip(text, cap) {
  if (text.length <= cap) return text;
  const head = text.slice(0, Math.floor(cap * 0.35));
  const tail = text.slice(-Math.floor(cap * 0.55));
  const n = (text.slice(head.length, text.length - tail.length).match(/\n/g) || []).length;
  return head + '\n\u22ef ' + T('out_omitted', { n }) + '\n\n' + tail;
}
// `.more` now lives on the wrapper (.tbox), not on the scrolling <pre>: the fade
// overlay is its sibling, and a pseudo-element/position:sticky *inside* the
// scroller (the first design) made this Chromium lose the clip and paint the
// overflowing lines outside the box.
// the fade dissolves instead of snapping off: over the last RAMP px of scroll it
// is proportionally weaker, so reaching the end (or the top) is a fade-out of the
// fade, not a switch. On touch, where the fling stops at a pixel, the snap reads
// as a flicker. The ramp is the overlay's own height (1.8em), so the cue is full
// when a whole fade-height of lines is still hidden and gone when none is.
function fadeRamp(w) {
  // cached per element, but re-measured whenever the layout tier could have
  // changed (a resize/rotation can flip media queries and with them the box
  // font the 1.8em fade is sized from)
  if (w.__rampTok !== rampTok) {
    // read the overlay's own height, so the ramp cannot drift from the CSS
    const el = w.querySelector('.tfade');
    const h = el && parseFloat(getComputedStyle(el).height);
    w.__ramp = h > 4 ? h : 22;
    w.__rampTok = rampTok;
  }
  return w.__ramp;
}
// the sideways twin: the ramp is the band's OWN width — 1.2em in app.css, and the em is
// the WRAPPER's font (the chat's 15px), not the code's 12px, so it measures ~18px. Read
// from the CSS so the two cannot drift; --scenario tables fails if the width the page
// paints and the ramp markMoreX() divides by move apart. A hidden band reports
// width:auto (NaN), so the loop takes the first band that IS painted, and 18 is only the
// fallback for the case where both are hidden — keep it near the CSS token.
function fadeRampX(w) {
  if (w.__rampXTok !== rampTok) {
    let wd = NaN;
    for (const el of w.querySelectorAll('.tfade')) {
      const v = parseFloat(getComputedStyle(el).width);
      if (v > 4) { wd = v; break; }
    }
    w.__rampX = wd > 4 ? wd : 18;
    w.__rampXTok = rampTok;
  }
  return w.__rampX;
}
let rampTok = 1;
window.addEventListener('resize', () => { rampTok++; });
function markMore(box) {
  const rem = box.scrollHeight - box.scrollTop - box.clientHeight;   // lines still below
  const up = box.scrollTop;                                         // lines still above
  const over = rem > 0.5, above = up > 0.5;
  box.classList.toggle('more', over);
  box.classList.toggle('moretop', above);
  const w = box.closest && box.closest('.tbox, .navscroll');
  if (w) {
    w.classList.toggle('more', over); w.classList.toggle('moretop', above);
    const ramp = fadeRamp(w);
    w.style.setProperty('--fadeb', Math.max(0, Math.min(1, rem / ramp)).toFixed(3));
    w.style.setProperty('--fadet', Math.max(0, Math.min(1, up / ramp)).toFixed(3));
  }
  // the «Resultado:» rule exists only while the result box has something to show
  // (before the tool answers, the card is a single box and needs no divider).
  // It lives here because every writer of an output box ends up in markMore.
  const card = box.closest && box.closest('.msg.tool');
  if (!card) return;
  if (box.classList.contains('tres')) {
    card.classList.toggle('hasres', !!(box.textContent || '').trim());
  }
  if (box.classList.contains('targs') || box.classList.contains('tdiff')) {
    const src = card.querySelector('.targs, .tdiff');
    const has = !!src && !!(src.textContent || '').trim();
    card.classList.toggle('hasargs', has);
    setCaption(card, has);          // a caption with nothing under it is noise
  }
}
// The sideways twin of markMore(): the gates are the same 0.5px (a flung list stops at
// an exact pixel), the classes live on the wrapper, and the ramp dissolves the band
// instead of snapping it off. Nothing here follows a «tail»: a code block's sideways
// scroll has no newest end, so there is no per-box pin like the output boxes' __stick.
function markMoreX(box) {
  const room = box.scrollWidth - box.clientWidth;
  const gone = box.scrollLeft;
  const over = room - gone > 0.5, behind = gone > 0.5;
  box.classList.toggle('moreright', over);
  box.classList.toggle('moreleft', behind);
  // the per-column cap of a table: a column is never wider than the window it is read in
  // (a prose column measured 1140px on ONE line inside a 313px window, 2026-11-29: reading
  // the column WAS a sideways scroll). The number is the SCROLLER's own painted width, so
  // the cap cannot drift from what the page shows, and a table markdown nested under a list
  // item (that window measures 292, not 313) caps by its own window. A zero read leaves the
  // old value alone: no cap beats a cap of zero.
  if (box.classList.contains('mdscroll') && box.clientWidth > 4) {
    box.style.setProperty('--cellmax', box.clientWidth + 'px');
  }
  const w = box.closest && box.closest('.prebox, .mdbox');
  if (!w) return;
  w.classList.toggle('moreright', over); w.classList.toggle('moreleft', behind);
  const ramp = fadeRampX(w);
  w.style.setProperty('--fader', Math.max(0, Math.min(1, (room - gone) / ramp)).toFixed(3));
  w.style.setProperty('--fadel', Math.max(0, Math.min(1, gone / ramp)).toFixed(3));
}
// a block's cue depends on how much of the line fits, so it is decided again whenever
// the CHAT changes width — the sidebar collapsing is not a window resize. Width only:
// #chat resizes vertically with every streamed line, and that changes nothing here.
let mdBoxW = 0;
new ResizeObserver(() => {
  const w = chat.clientWidth;
  if (w === mdBoxW) return;
  mdBoxW = w;
  chat.querySelectorAll('.prebox > pre, .mdbox > .mdscroll').forEach(markMoreX);
}).observe(chat);

// the caption above the first box, painted only while that box has content
function setCaption(card, on) {
  function captionText(lbl) {
    const t = lbl.kind === 'command' ? fmtTimeout(lbl.timeoutSec) : null;
    return T('lbl_' + lbl.kind) + (t ? ' ' + T('timeout_in', { t }) : '') + ':';
  }
  const line = card.querySelector('.insep');
  if (!line) return;
  line.textContent = (on && card.__lbl) ? captionText(card.__lbl) : '';
}
function setOut(box, text, follow) {
  if (!box) return;
  box.textContent = text;
  if (follow && box.__stick !== false) box.scrollTop = box.scrollHeight;
  markMore(box);
}
// every box keeps its own pin: scrolling one upwards is the reader taking over
// for that box only — the page's own pin is untouched (overscroll-behavior in
// the CSS stops the two from chaining)
// the sideways scroll of a code block is its own; the page has nothing sideways to pull,
// so this only keeps the cue honest while the reader drags
function outPinX(box) {
  if (!box || box.__pinnedX) return;
  box.__pinnedX = true;
  box.addEventListener('scroll', () => markMoreX(box), { passive: true });
}
function outPin(box) {
  if (!box || box.__pinned) return;
  box.__pinned = true; box.__stick = true;
  box.addEventListener('scroll', () => {
    const top = box.scrollTop, sh = box.scrollHeight;
    // a shrink (streamed tail replaced by a shorter final result) clamps
    // scrollTop on its own: that is not the reader scrolling up
    if (sh >= (box.__lastSH ?? 0) - 8 && top < (box.__last ?? top) - 1) box.__stick = false;
    if (sh - top - box.clientHeight < 6) box.__stick = true;    // back at the newest line
    box.__last = top; box.__lastSH = sh; markMore(box);
  }, { passive: true });
}
// a result loaded from history (or from a toolResult message that never had a
// live card) is read from the top — nobody is following its tail any more
// put a history result into the card that already shows its call
function adoptResult(card, m, tid) {
  const out = m.out ?? ((m.content || []).map(p => p.text ?? '').join('\n'));
  if (card.__lazy) card.__lazy.result = out;   // body not painted yet: data joins data
  else histResult(card, out);
  card.__fullResult = out;   // the ⋯ copy and the line stats never see the cap
  const td = tid != null ? HIST_TOOLS.get(tid) : null;
  setStat(card.querySelector('.tstat'), m.isError ? { key: 'tool_error' }
    : (td != null ? { key: 'tool_ok', tail: ' ' + fmtDur(Math.max(0, Math.round(td / 1000))) }
                  : { key: 'tool_ok' }));
  delete card.dataset.interrupted;        // it did finish, whatever the file said
  if (!card.__entry) card.__entry = {};
  card.__entry.result = out;
  card.__ts = card.__ts || m.timestamp || null;
  // the file says it finished, so a live entry for this id is not running any
  // more — without this the 1s ticker would keep appending «a executar… Ns»
  // under the ✓ of a card whose result was just adopted from history
  const live = tid != null ? liveTools.get(tid) : null;
  if (live && !live.done) { live.done = true; runningExec.delete(live); markCompleted(tid); }
}
function histResult(el, out) {
  const box = el.querySelector('.tres');
  el.__fullResult = out;
  if (!box) return;               // body never painted: the ⋯ reads __fullResult
  setOut(box, fullClip(out, OUT_CAP), false);
  box.scrollTop = 0; markMore(box);
}
// the full text is kept whatever the paint state: the ⋯ copy and the line stats
// must never see the cap of the visible window (measured: 18 062 chars rendered,
// 97 897 copied) — which is also what lets a LAZY card answer the ⋯ with no paint.
// --- the body of a collapsed history card, painted on demand ----------------
// A history card arrives with its data and no body (see renderMessage). One door
// paints it, and it paints ONCE: keeping the body after the first open is
// deliberate. Most closes are not the reader losing interest but the automatic
// machinery (a card leaving the window, the turn-end sweep), and re-rendering
// inside the next click would jank the roll — and reset the box's own scroll pin,
// which is where the reader had left a 9000-line log. Releasing on close is the
// wrong trigger; if memory ever demands an eviction it will be by count, here.
function materialize(el) {
  if (!el || !el.__lazy) return null;
  const L = el.__lazy;
  el.__lazy = null;                    // idempotent: the second call is a no-op
  el.__painted = true;
  const dbody = el.querySelector('.dbody');
  if (L.kind === 'thinking') {
    if (dbody && !dbody.children.length) dbody.innerHTML = '<div class="md"></div>';
    renderMd(dbody.querySelector('.md'), L.text);
    return el;
  }
  // a closed history card carries no body at all — boxes, separators and the
  // cut-off cues are built here, once, and the boxes get their pin with it
  if (dbody && !dbody.children.length) {
    dbody.innerHTML = bodySkeleton();
    putLbl(el.querySelector('.outsep'), 'lbl_result', null, false, ':');
    outPin(el.querySelector('.targs')); outPin(el.querySelector('.tres'));
  }
  if (L.args != null) applyToolArgs(el, L.name, L.args);
  if (L.result != null) histResult(el, L.result);
  return el;
}

// ---- the frontier at the top of the chat ------------------------------
// pi's live conversation (get_messages) begins at the last compaction, so a
// resumed session looks like it starts in the middle. The older turns are still
// session entries: get_entries returns the whole append-only tree, and every
// compaction entry carries firstKeptEntryId — the exact first entry kept.
// A marker always sits at the top of the chat: while older turns are hidden it
// is a button that loads the next chunk, and it STAYS the first element, so the
// freshly loaded messages appear right underneath it and it remains reachable
// at the top for the next click. When nothing is hidden left it is the static
// «start of the conversation» label — which it also is in a session that was
// never compacted, so the top of the chat always says where it begins.
const PAGE_MAX = 80;    // entries per click: ~120 bubbles ≈ 1.2s (measured)
const BATCH = 14;       // entries per frame while a chunk is being inserted
let BRANCH = null;      // active branch of the session tree, root -> leaf
let BRANCH_CUT = 0;     // entries before this index are not rendered yet
let FRONTIER = null;    // the marker: a button, then the static label

function setupFrontier(hasHidden) {
  if (FRONTIER) { FRONTIER.remove(); FRONTIER = null; }
  BRANCH = null; BRANCH_CUT = 0;
  FRONTIER = document.createElement(hasHidden ? 'button' : 'div');
  FRONTIER.className = 'chatTop' + (hasHidden ? '' : ' end');
  if (!hasHidden) FRONTIER.textContent = T('chat_start');
  else { FRONTIER.type = 'button'; FRONTIER.onclick = loadOlder; FRONTIER.title = T('compact_more'); }
  chat.prepend(FRONTIER);
  labelFrontier();
}
function labelFrontier() {
  if (!FRONTIER) return;
  if (FRONTIER.classList.contains('end')) { FRONTIER.textContent = T('chat_start'); return; }  // also re-translates on a language switch
  const hidden = BRANCH ? BRANCH.slice(0, BRANCH_CUT).filter(e => e.type === 'message').length : -1;
  if (hidden === 0) {                        // reached the root: a label, not a button
    FRONTIER.className = 'chatTop end';
    FRONTIER.onclick = null;
    FRONTIER.disabled = false;
    FRONTIER.textContent = T('chat_start');
    return;
  }
  FRONTIER.disabled = false;
  // the count is what makes repeated clicks read as progress instead of a hang
  FRONTIER.textContent = hidden < 0 ? T('compact_more') : T('compact_more_n', { n: hidden });
}
function toTop() {          // the very top of the chat, so the marker's 12px top
  stickBottom = false;      // margin (#chat > :first-child) stays visible above it
  chat.scrollTop = 0;       // (moving the reader on purpose: the pin must let go)
}
function loadOlder() {
  function branchOf(data) {          // walk leaf -> root: the branch pi is on
    const by = new Map();
    for (const e of (data && data.entries) || []) if (e.id) by.set(e.id, e);
    const out = []; const seen = new Set();
    let cur = data && data.leafId;
    while (cur && by.has(cur) && !seen.has(cur)) { seen.add(cur); out.push(by.get(cur)); cur = by.get(cur).parentId; }
    return out.reverse();
  }
  if (!FRONTIER || FRONTIER.disabled) return;
  FRONTIER.disabled = true; FRONTIER.textContent = T('compact_loading');
  // the marker comes up to meet the reader: the chunk lands right under it and
  // the next tap is already under the thumb
  toTop();
  postCommand({ type: 'get_entries' }, r => {
    if (!r.success) { FRONTIER.disabled = false; FRONTIER.textContent = T('compact_retry'); return; }
    if (!BRANCH) {
      BRANCH = branchOf(r.data);      // r is the response envelope: entries live in r.data
      let last = -1;
      BRANCH.forEach((e, i) => { if (e.type === 'compaction') last = i; });
      const kept = last >= 0 ? BRANCH[last].firstKeptEntryId : null;
      const ki = kept ? BRANCH.findIndex(e => e.id === kept) : -1;
      // safety net: an unknown edge must not hide the whole branch
      BRANCH_CUT = ki > 0 ? ki : (last > 0 ? last : 0);
    }
    if (BRANCH_CUT <= 0) { labelFrontier(); return; }
    let edge = 0;
    for (let i = BRANCH_CUT - 1; i >= 0; i--) if (BRANCH[i].type === 'compaction') { edge = i; break; }
    const start = Math.max(edge, BRANCH_CUT - PAGE_MAX);   // one chunk at a time
    const page = BRANCH.slice(start, BRANCH_CUT);
    BRANCH_CUT = start;
    insertOlder(page, labelFrontier);
  });
}
// The normal helpers render at the end of the chat, so each batch is moved just
// BELOW the marker, in front of everything already loaded: the marker stays the
// first element, the reading order stays oldest → newest, and the reader can
// keep tapping it at the top. Rendering 140 history messages in one pass blocked
// the page for 5.3s / 8.9s (measured) — hence BATCH per frame, with the marker
// re-pinned to the top each frame while the reader is still next to it.
function insertOlder(page, done) {
  let i = 0;
  let tail = null;    // the chunk's own last placed element (insert-after door)
  dropChatSelection();          // the walk moves elements; a range into one of them is stale
  const step = () => {
    // identity diff, never a child COUNT: renderMessage may also REMOVE a
    // chat child (the merge dedup takes out an orphan result card once its
    // call appears), and a count-based window shifts onto the wrong elements
    const before = new Set(chat.children);
    batchScroll(() => {
      for (let k = 0; k < BATCH && i < page.length; k++, i++) {
        const e = page[i];
        try {
          if (e.type === 'message') renderMessage(e.message);
          else if (e.type === 'compaction') chat.appendChild(compactCard(e));
        } catch (err) { console.warn('old message skipped', e.id, err); }  // one bad entry must not strand the rest
      }
    // each fresh element lands right after the chunk's last placed one, so
    // the reading order stays oldest → newest under the marker. The anchor
    // of the FIRST frame (FRONTIER.nextSibling) must not be trusted as a
    // permanent landmark: it can be exactly one of the duplicates the dedup
    // removes (a live-window toolResult whose call is being paged in right
    // now), and insertBefore(<detached>) throws — which froze the marker on
    // «a carregar…» and left the rest of the batch stranded at the END of
    // the chat, after the newest bubble. insert-after a tracked tail has no
    // landmark to lose.
      for (const el of [...chat.children].filter(el => !before.has(el))) {
        chat.insertBefore(el, tail ? tail.nextSibling : FRONTIER.nextSibling);
        tail = el;
      }
    });   // end of the batch: ONE scroll lands this frame's chunk
    // the reader stays where they were; if they are at the marker, the marker
    // stays glued to the top of the page so the next tap is right there
    if (chat.scrollTop < 60) toTop();         // stay at the top as the chunk fills in
    if (i < page.length) requestAnimationFrame(step);
    else done && done();
  };
  requestAnimationFrame(step);
}

function compactCard(e) {
  const det = document.createElement('details');
  // deliberately NOT a .msg: bubbles carry the sticky header plate (a
  // page-coloured band spanning the whole list), which for a one-line note
  // reads as a broken, half-drawn bubble
  det.className = 'compactCard';
  det.innerHTML = `<summary><span class="tlbl"></span><span class="cdet"></span></summary>` +
                  `<div class="dbody"><div class="md"></div></div>`;
  putLbl(det.querySelector('summary .tlbl'), 'compact_card');
  if (e.tokensBefore != null) {
    det.querySelector('.cdet').textContent = ' · ';
    const t = document.createElement('span');
    putLbl(t, 'compact_tokens', { n: fmt(e.tokensBefore) });
    det.querySelector('.cdet').appendChild(t);
  }
  renderMd(det.querySelector('.md'), e.summary || '');
  return det;
}

function renderMessage(m) {
  if (!m) return;
  const dur = (m.role === 'assistant' && m.timestamp != null) ? (HIST_DUR.get(m.timestamp) ?? null) : null;
  if (m.role === 'user') {
    const t = typeof m.content === 'string' ? m.content
      : (m.content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
    const imgs = typeof m.content === 'string' ? [] : (m.content || []).filter(p => p.type === 'image');
    if (t || imgs.length) {
      const el = addMsgMd('user', T('who_user'), t, 'who_user');
      el.__ts = m.timestamp || null;
      appendImgs(el, imgs);
      addKebab(el, () => ({ copy: t, time: m.timestamp }));
    }
  } else if (m.role === 'assistant') {
    for (const part of (m.content || [])) {
      if (part.type === 'thinking' && part.thinking) {
        addThinkingMd(part.thinking, m.usage, dur, m.timestamp);
      } else if (part.type === 'text' && part.text) {
        const el = addMsgMd('assistant', 'pi', part.text);
        // pi's RAW part text, kept on the element: the `.md` holds RENDERED markdown, so
        // comparing it with a live bubble's raw deltas is not a comparison (a **bold**
        // silently breaks the dup rule — measured: the same words painted twice).
        el.__raw = part.text;
        addKebab(el, () => ({ copy: part.text, usage: m.usage || null, durationMs: dur, time: m.timestamp }));
      } else if (part.type === 'toolCall' || part.type === 'tool_use') {
        const name = part.name || part.toolName || 'tool';
        const tid = part.id || part.toolCallId;
        // a call pi has NOT finished has no toolResult in the file: the live
        // card on screen IS that call. The wipe of a resync detached it, so it
        // comes back with the output it already streamed — and no second card
        // for the same run (measured: a long bash came out as an «interrompida»
        // card plus a fresh one below, its output flowing there)
        const live = tid != null ? liveTools.get(tid) : null;
        if (live && !live.done) {
          if (!live.el.isConnected) { chat.appendChild(live.el); smartScroll(); }
          HIST_CARDS.set(tid, live.el);
          live.el.__tid = tid;
          continue;
        }
        const td = (tid != null && HIST_TOOLS.get(tid) != null) ? HIST_TOOLS.get(tid) : null;
        // no recorded duration means pi never wrote the result: the run was
        // interrupted (phone asleep, bridge restarted). Say so instead of leaving
        // the card looking unfinished.
        const args = part.arguments ?? part.input;
        // args=null: the body is NOT painted here. A collapsed history card shows
        // its summary and nothing else, so painting it is work nobody sees — 90%
        // of the text of a 200-turn redraw lives in a CLOSED body (measured:
        // 1.08M of 1.21M chars, ~9s of the 13.4s render). The data rides on the
        // element and materialize() paints it once, on the first open.
        const el = toolCard(name, null, false,
          // the WORD is ours (labelled, survives a language swap); only the
          // duration is pi's. An empty toolResult never reaches adoptResult
          // (renderMessage returns early on it), so the ✓ must live here too.
          td != null ? { key: 'tool_ok', tail: ' ' + fmtDur(Math.max(0, Math.round(td / 1000))) }
                     : { key: 'interrupted' }, null, true);
        el.__lazy = { name, args };
        // the summary is all a closed card says, so it has to say what the run
        // was — the live path labels it the same way at toolDone (name + the
        // first line of the command / the file it touched)
        const lab = el.querySelector('summary b');
        if (lab) lab.textContent = toolLabel({ name, args });
        if (td == null) el.dataset.interrupted = '1';   // so a language swap can re-word it
        el.__entry = { name, args, ts: m.timestamp, durationMs: td };   // for the history ⋯ menu
        el.__tid = tid;                                 // syncLiveTail adopts the tail by id
        if (tid != null) HIST_CARDS.set(tid, el);
        const orph = tid != null && HIST_ORPHANS.get(tid);
        if (orph) {                       // its result was already on screen below
          HIST_ORPHANS.delete(tid);
          adoptResult(el, orph, tid);
          if (orph.el && orph.el.isConnected) orph.el.remove();   // the duplicate goes
        }
      }
    }
    if (m.stopReason === 'error') flash(T('model_error_msg', { err: m.errorMessage || '?' }));
  } else if (m.role === 'compactionSummary') {
    // pi's own summary of what was dropped: the same thing a `compaction`
    // *entry* is in the session file, seen from get_messages instead. Before,
    // this role fell through the chain and was silently dropped — so of two
    // compactions the reader could only ever find the older one.
    chat.appendChild(compactCard({ summary: m.summary, tokensBefore: m.tokensBefore, timestamp: m.timestamp }));
  } else if (m.role === 'toolResult') {
    const out = (m.content || []).map(p => p.text ?? '').join('\n');
    const tid = m.toolCallId;
    if (!out) return;
    const card = tid != null ? HIST_CARDS.get(tid) : null;
    if (card && card.isConnected) {
      adoptResult(card, m, tid);          // one card, exactly as it looked live
    } else {
      // no call card here: a toolResult whose call sits in a turn that is not
      // loaded yet, or an abandoned branch — it keeps its own card, and that
      // card is adopted if the call shows up later (see HIST_ORPHANS)
      const el = toolCard('resultado', null, false, m.isError ? { key: 'tool_error' } : null, 'lbl_result', true);
      el.__ts = m.timestamp;
      // lazy like every other history card: this one's whole content IS its body
      el.__lazy = { name: 'resultado', args: null, result: out };
      el.__fullResult = out;                            // the ⋯ never needs the paint
      if (tid != null) HIST_ORPHANS.set(tid, Object.assign(m, { el, out }));
    }
  }
}

// --- live pi text, with markdown re-rendered (throttled to ~1 frame)
function startLive() {
  liveText = '';
  if (!liveStartTs) liveStartTs = Date.now();
  liveAssistantEl = document.createElement('div');
  liveAssistantEl.className = 'msg assistant';
  liveAssistantEl.__liveText = true;
  liveAssistantEl.__raw = '';
  // when this bubble was made: the fold reply compares the MESSAGE's real start with it,
  // which is how a page learns it JOINED a message already in flight — and that the file
  // will know more than this page does the moment that message ends
  liveAssistantEl.__born = Date.now();
  liveAssistantEl.__msg = liveMsgEpoch;      // which message's numbering __idx refers to
  liveAssistantEl.innerHTML = '<div class="who">pi</div><div class="md live"></div>';
  attachLive(liveAssistantEl, true);
}
// Park it or show it, in creation order. `ofMsg` marks the bubbles that are parts
// of the message still being written (text and reasoning): those are the ones the
// history can already contain when the redraw happens after an unseen message_end,
// and then they must NOT be put back (the reader would read the same text twice).
// A running tool card is not of the message: the history names the call, and the
// id machinery (renderMessage / syncLiveTail) is what re-anchors it.
function attachLive(el, ofMsg) {
  liveMsgEls.push(el);
  if (ofMsg) el.__liveMsg = true;
  if (chatDrawn) chat.appendChild(el);
  else el.remove();          // born before any history: parked until the redraw lands
  return el;
}
// After the history has been painted: put back, in creation order, every live
// element this turn made that the redraw does not contain.
// The dup comparison has two strengths, because the two cases are not equally provable.
// EXACT (normalized) is decisive from a handful of characters. A PREFIX — the live segment
// stopped where the link died, so pi's finished part continues it — is only decisive when
// it is long: a 12-char prefix can be the same boilerplate («Vou reler …») from an older
// message, and dropping a LIVE bubble takes text off the screen while it is being written.
// A duplicate bubble is the lesser evil; lost text is not.
const PREFIX_FLOOR = 24;
function reattachLiveMsg() {
  // Membership comes from the live maps, never from the list alone: the list only gives
  // the ORDER. A bubble of a message that has finished is not in those maps (finalizeLive
  // drops liveAssistantEl, endAllThinking empties liveThinking), and re-anchoring one of
  // those would put a dead bubble after the history's own cards — measured: it moved the
  // text bubble after the running tool's card, the card stopped being the tail, and
  // syncLiveTail/syncOpenBubbles then left it «interrompida» and shut.
  const alive = new Set();
  for (const el of turnThink) alive.add(el);
  for (const e of liveThinking.values()) alive.add(e.el);
  if (lastLiveBubble) alive.add(lastLiveBubble);
  if (liveAssistantEl) alive.add(liveAssistantEl);
  // RAW against RAW, per bubble, and only against the tail the redraw just painted: a live
  // part can only duplicate the message pi finished inside the gap, and that message is
  // always the LAST thing in the history. Both sides carry pi's unrendered text (`__raw`),
  // because the .md of a painted bubble is markdown — the byte-compare against rendered
  // markdown is exactly the hole this fell into (regression of 2025-11-21, reproduced by
  // --scenario resync: the same words twice and a «raciocínio» after the final text).
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  // How far back the file's copy of a live part can sit: the open TURN (the tiers and their
  // floors: AGENTS, "re-anchor dedupe"). The window used to be the LAST 12 children, justified
  // by «a live part can only duplicate the message pi finished inside the gap». True of the
  // MESSAGE, FALSE of the PART: one message is spread over a text bubble, a reasoning bubble
  // and a dozen tool cards, so a part written early sits deeper than 12 and its copy was
  // simply invisible — the phone drew the answer and then, UNDER it, a whole reasoning bubble
  // the file already had (2025-11-22; --scenario resync reproduces it: «2 raciocínios, a
  // última é o raciocínio, 21 bolhas do fim»). The file's copy did not move: only the walk
  // changed. Depth costs evidence because a match 20 bubbles back is a coincidence, not the
  // gap this page fell through; a short live fragment stays on screen however many twins it
  // has deeper down (a stray duplicate is the lesser evil; lost text is not).
  const NEAR_WINDOW = 12, TURN_CAP = 400;
  const kids = [...chat.children];
  let from = 0;
  for (let i = kids.length - 1; i >= 0; i--) {
    const cl = kids[i].classList;
    if (cl && cl.contains('user')) { from = i + 1; break; }   // the turn this page was in
  }
  if (kids.length - from > TURN_CAP) from = kids.length - TURN_CAP;  // bound the compare on a giant turn
  const histText = [], histThink = [], deepText = [], deepThink = [];
  for (let i = from; i < kids.length; i++) {
    const el = kids[i];
    if (!el.classList) continue;
    const near = i >= kids.length - NEAR_WINDOW;
    if (el.classList.contains('thinking')) {
      const raw = el.__raw != null ? el.__raw
        : (el.__lazy ? el.__lazy.text : ((el.querySelector('.md') || {}).textContent || ''));
      if (norm(raw)) (near ? histThink : deepThink).push(norm(raw));
    } else if (el.classList.contains('assistant') && el.__raw != null && norm(el.__raw)) {
      (near ? histText : deepText).push(norm(el.__raw));
    }
  }
  // exact, or a prefix long enough to be decisive (the live segment stopped where the link
  // died, so it is a prefix of what pi finally wrote; the reverse is a segment that ran
  // past what the file holds).
  const dupOf = (list, raw) => { const n = norm(raw);
    if (n.length < 4) return false;
    return list.some((h) => h === n
      || (n.length >= PREFIX_FLOOR
          // prefix: the live part stopped where the link died. SUFFIX: this page JOINED a
          // message already in flight, so its copy starts mid-sentence and the file's copy
          // (or a redraw's) contains it whole — the case the phone sent photos of.
          && (h.startsWith(n) || n.startsWith(h) || h.endsWith(n) || n.endsWith(h)))); };
  // The deep tier: proof, not resemblance (see the window note above). EXACT from
  // PREFIX_FLOOR, and a PREFIX/SUFFIX only from DEEP_FLOOR — the renderer froze in the middle
  // of a block, so this page holds its first half and the file holds it whole, which is the
  // same stray bubble one character later. 24 characters of boilerplate can repeat inside one
  // turn («vou reler o ficheiro…»); 120 characters of the same words cannot be an accident.
  const DEEP_FLOOR = 120;
  const dupDeep = (list, raw) => { const n = norm(raw);
    return n.length >= PREFIX_FLOOR && list.some((h) => h === n
      || (n.length >= DEEP_FLOOR
          && (h.startsWith(n) || n.startsWith(h) || h.endsWith(n) || n.endsWith(h)))); };
  const thinkRaw = new Map();
  for (const e of liveThinking.values()) thinkRaw.set(e.el, e.text);
  for (const el of liveMsgEls) {
    if (!el || el.isConnected) continue;
    if (el.__toolId) {
      // a running card whose call the redraw painted is the SAME run seen twice: the id
      // machinery (renderMessage / syncLiveTail / orphanOut) owns that case, and it owns
      // it better — fullResync clears liveTools, so this element is nobody's entry more
      if (HIST_CARDS.has(el.__toolId)) { el.remove(); continue; }
      if (!liveTools.has(el.__toolId)) continue;
    } else if (!alive.has(el)) continue;
    else if (el.classList.contains('thinking')) {
      // nothing was ever written into it, or the history already paints that reasoning
      const raw = thinkRaw.get(el);
      if (!norm(raw) || dupOf(histThink, raw) || dupDeep(deepThink, raw)) { el.remove(); continue; }
    } else if (el.__liveText) {
      // EMPTY is droppable evidence too: nothing was ever written into this bubble (the page
      // joined a turn while pi was still thinking before its first word, and the redraw then
      // painted the whole message from the file). Leaving it hangs a bubble of NOTHING under
      // the answer (the harness measured an empty assistant bubble last). Dropping it costs
      // no words: the next delta runs appendLive, which calls startLive again.
      // «Empty» must be read from BOTH places: __raw is written inside the rAF that renders
      // the segment, so it lags one frame behind liveText — and a bubble whose delta has only
      // just landed is empty in __raw while it already holds words (that is exactly what the
      // reload scenario caught: the parked bubble was dropped and the next delta started a
      // second one, printing «e continua.» alone).
      const pending = (el === liveAssistantEl) ? liveText : '';
      if (!(norm(el.__raw) || norm(pending))
          || dupOf(histText, el.__raw) || dupDeep(deepText, el.__raw)) { el.remove(); continue; }
    }
    chat.appendChild(el);
  }
  // Whatever the loop dropped is no longer live state, or the machinery keeps writing into a
  // detached node (that is how the stranded-bubble bug came back the first time) and the
  // next redraw would find a ghost in the maps.
  if (liveAssistantEl && !liveAssistantEl.isConnected) { liveAssistantEl = null; liveText = ''; liveSplit = 0; }
  if (lastLiveBubble && !lastLiveBubble.isConnected) lastLiveBubble = null;
  for (const [idx, e] of [...liveThinking]) if (!e.el.isConnected) liveThinking.delete(idx);
  turnThink = turnThink.filter((el) => el.isConnected);
  liveMsgEls = liveMsgEls.filter((el) => el.isConnected);
}
// A page that was NOT there for the first part of the answer. `get_messages` does not
// contain the message pi is still writing (measured against a real pi: during a turn every
// answer ends with that turn's user message; the assistant one appears only at its
// message_end) and a NEW SSE link deliberately gets no ring replay — so the reload used to
// start the answer where the reload landed, losing the part already on the reader's screen
// (reported: «a bolha onde está a ser criada a conversa começa a meio»). The bridge has been
// watching pi's whole time and folds those deltas (LiveFold in server.py); this asks for the
// fold and replays it through the SAME live functions a delta uses, so the result is
// indistinguishable from having been there (all the doors: AGENTS, "the live turn").
// There is deliberately NO "we already have live content" guard here: on a reload pi's
// ongoing deltas reach the new page BEFORE the fold answer lands, so the bubble already
// exists by then and that guard used to throw the answer away. The merge below is by
// contentIndex, and when the two texts do not line up OURS stays: taking words off the
// screen while pi writes them is the one thing this machinery may not do.
function foldMerge(ours, theirs) {
  const a = ours || '', b = theirs || '';
  if (b.length > a.length && b.replace(/\s+$/, '').endsWith(a.replace(/\s+$/, ''))) return b;
  return a;
}
let restoreSeq = 0;
// Finish a turn the bridge says is over, with the two calls message_end would have run.
// No words are lost: the text is already rendered in these bubbles, and the file now holds
// the same message, so the redraw's own dedupe is what replaces them. What must not happen
// is leaving them OPEN — `alive` in reattachLiveMsg is built from the live maps, so an open
// bubble of a finished message is a bubble the next redraw puts at the END of the chat.
function closeFoldTurn(startedAt) {
  if (!liveAssistantEl && !liveThinking.size && !turnThink.length && !lastLiveBubble) return;
  endAllThinking();
  finalizeLive(undefined, null, startedAt ? Date.now() - startedAt : null, null);
  liveSplit = 0;
  liveMsgEls = [];
  turnThink = [];
}
function restoreLiveTurn() {
  if (!streaming || !chatDrawn) return;
  if (restoreAsked) return;   // one question per draw: refreshState polls, and a turn
  // with no deltas yet (pi thinking, a long tool) would otherwise ask every poll
  restoreAsked = true;
  const seq = ++restoreSeq;
  api('/api/live_turn').then((d) => {
    if (seq !== restoreSeq || !chatDrawn) return;
    if (!d || d.error) return;
    if (!streaming) {
      // The page is no longer in a turn, so there is nothing to replay. But it may still be
      // HOLDING the bubbles of a message whose message_end was broadcast to NOBODY: the link
      // died and reconnected, pi finished inside that gap, and refreshState zeroed
      // `streaming` before this answer landed. Returning then leaves those bubbles as live
      // state forever — no message_end will ever reach this page to clear `turnThink` or
      // finalize the segments — and `reattachLiveMsg` builds its `alive` set from those maps,
      // which is the other half of the phone's «uma resposta final e um thinking perdido por
      // baixo» (2025-11-22): a finished message's parts walking back under the answer.
      // CLOSE only when BOTH authorities agree the turn is over: this page's state and the
      // bridge's own fold. A restarted bridge has an EMPTY fold (`open:false`) while pi's turn
      // is genuinely still open — closing on the fold alone would finalize a bubble pi is
      // writing and split the message (measured in the harness, where a stubbed
      // isStreaming:true met the sandbox's legitimately empty fold: the live fragment went
      // from `vivo="a responder "` to `vivo=""`, and the live reasoning map emptied).
      if (d.open === false) closeFoldTurn(d.startedAt);
      return;
    }
    // A turn this page IS in. Only an explicit `open:true` has a fold to replay: a reply with
    // no flag (an older bridge, a route that answered `{}`) says nothing and must change
    // nothing.
    if (d.open !== true) return;
    const parts = (d.parts || []).filter((p) => p && p.text);
    if (!parts.length) {
      // The turn is open and the bridge has NOTHING: it drops the fold at message_end, and
      // a page that reloads into a long chat finishes its redraw after the block it joined
      // has finished being written (measured on the real session: 58 of its 164 live_turn
      // lines are exactly this). Nothing is left to replay, and `message_end` may already
      // have happened — a redraw is then the only door left, because the file has the
      // whole message while this page holds a tail of it.
      if (liveMidBlock && (liveAssistantEl || lastLiveBubble || liveThinking.size)) {
        // The claim is enough; the DOOR is the one message_end already owns. A redraw from
        // here would wipe the chat on the strength of a promise from the file, and if the
        // file does not have that message after all the words are simply gone — the reload
        // scenario named exactly that (the bubble came back as 0 bubbles).
        liveJoinedMid = true;
        liveMidBlock = false;        // one claim per joined block
      }
      return;
    }
    const foldText = new Map(parts.map((p) => [p.idx, p.text]));

    // When this page is ALREADY watching part of the message, patching block by block is
    // wrong: the page's bubbles may be a LATE block (it joined mid-message, so its copy is
    // the tail of a block the stream was already past), and appending the fold's earlier
    // blocks at the end of the chat inverts the message — which is what the phone
    // photographed: one text block shown as two bubbles cut mid-word, with a reasoning
    // bubble between them. So: if everything we hold is inside what the bridge has, we
    // REBUILD the message's blocks in pi's order (one bubble per block, the live maps
    // keyed the way the live path leaves them). If any of it is NOT inside the fold, we
    // keep ours and only merge — taking words off the screen while pi writes them is the
    // one thing this machinery may not do.
    const inside = (ours, theirs) => {
      const a = (ours || '').trim(), b = (theirs || '').trim();
      return !a || b === a || b.includes(a);
    };
    const mineText = [];
    if (lastLiveBubble && lastLiveBubble.isConnected) mineText.push(lastLiveBubble);
    if (liveAssistantEl && liveAssistantEl.isConnected && liveAssistantEl !== lastLiveBubble) {
      mineText.push(liveAssistantEl);
    }
    const mineThink = [...liveThinking.entries()].filter((e) => e[1].el.isConnected);
    const contained = mineText.every((el) => el.__idx != null && inside(el.__raw, foldText.get(el.__idx)))
      && mineThink.every(([idx, e]) => inside(e.text, foldText.get(idx)));
    if (parts.length && (mineText.length || mineThink.length) && contained) {
      for (const el of mineText) el.remove();
      for (const [, e] of mineThink) e.el.remove();
      liveAssistantEl = null; liveText = ''; liveSplit = 0; lastLiveBubble = null;
      liveThinking.clear(); turnThink = [];
      liveMsgEls = liveMsgEls.filter((el) => el.isConnected);
    }
    for (const p of parts) {
      if (p.kind === 'thinking') {
        const e = liveThinking.get(p.idx);
        if (e) {                                  // we are already watching this block
          const merged = foldMerge(e.text, p.text);
          if (merged !== e.text) {
            e.text = merged;
            if (e.raf) { cancelAnimationFrame(e.raf); e.raf = 0; }
            renderMd(e.el.querySelector('.md'), merged);
          }
        } else {
          closeLiveSegment();                     // the live path closes at every new block
          startThinking(p.idx);
          appendThinking(p.idx, p.text);
        }
        if (p.ended && liveThinking.has(p.idx)) {
          const el = liveThinking.get(p.idx).el;
          endThinking(p.idx, liveThinking.get(p.idx).text);
          // the fold knows the text, not when the block ended: leaving __end at "now"
          // would report a ~0ms reasoning block and an absurd tokens/s in the ⋯
          if (el) el.__end = null;
        }
        continue;
      }
      const mine = (liveAssistantEl && liveAssistantEl.__idx === p.idx) ? liveAssistantEl
        : (lastLiveBubble && lastLiveBubble.__idx === p.idx ? lastLiveBubble : null);
      if (mine) {
        const merged = foldMerge(mine.__raw, p.text);
        if (merged !== mine.__raw) {
          mine.__raw = merged;
          if (mine === liveAssistantEl) liveText = merged;
          renderMd(mine.querySelector('.md'), merged);
        }
      } else {
        closeLiveSegment();
        appendLive(p.text, p.idx);
      }
    }
    // the bridge saw the real start of the message: the elapsed timer stops lying about it
    if (d.startedAt) liveStartTs = d.startedAt;
    if (d.truncated) flashTemp(T('live_truncated'));
    // this page joined a message that had already started: whatever we hold of it is a
    // tail. The message's front is unrecoverable from the stream (pi resumes where it is,
    // not from the beginning) and the bridge drops its fold at message_end — so the file
    // becomes the better source the moment the message ends, and `message_end` redraws
    // quietly instead of leaving the tail on screen for the rest of the session.

    // and the case where there is NOTHING to merge because the fold was already reset (the
    // message ended inside the gap): if the bridge saw the message start BEFORE this page
    // built its first bubble of it, we joined mid-message and our copy is a tail — the
    // 2s slack is for the two clocks, never for taste
    // two doors, and they cover different shapes: the bridge saw the message begin before
    // this page built its first bubble of it (we joined at a BLOCK BOUNDARY and missed whole
    // blocks), or a delta arrived for a block whose *_start never did (we joined a block
    // MID-SENTENCE). The second needs no clock and no 2s slack.
    if (liveMidBlock
        || (d.startedAt && liveAssistantEl && d.startedAt + 2000 < (liveAssistantEl.__born || 0))) {
      liveJoinedMid = true;
    }
    smartScroll();
  });
}
let liveRaf = 0, liveStartTs = 0;
// One assistant message can interleave text, tool calls and reasoning. Keeping
// the whole message in a single bubble put the text written AFTER a tool call
// ABOVE that tool's card (the card is appended at the end), i.e. the order on
// screen was the reverse of what pi said. So the live bubble is closed whenever
// something else lands after it, and liveSplit counts the segments: with more
// than one, message_end must NOT paste the whole message text into the last
// segment (that would duplicate the earlier ones) — the message's tokens just
// go to the last one.
let liveSplit = 0, lastLiveBubble = null;
// Which content blocks THIS page has seen the `*_start` of, and whether a delta ever
// arrived for a block whose start never did. pi numbers the blocks of EVERY message from
// 0, so both facts belong to one message: `liveMsgEpoch` says which one a bubble belongs
// to, and the same epoch guards the block lookup below (a stale bubble of an older
// message must never be handed this message's text).
let liveStarts = new Set(), liveMidBlock = false, liveMsgEpoch = 0;
let HIST_DUR = new Map(), HIST_TOOLS = new Map(), turnThink = [];
let LAST_COMP = null;   // {key, n}: as compactações do ficheiro da sessão em ecrã
let orphanOut = new Map();   // toolCallId -> the output text a wiped running card showed
let compactNotice = null;   // the 🗜 line that lives only while compacting
let compactTxt = '';        // the wording the event gave us (it knows the reason)
let compactEventAt = 0;     // last moment an EVENT (not a poll) spoke about it

// One authority for the 🗜 line, and one door that puts it on screen or takes it
// off. It must survive the page: a reload, an SSE rebuild (fullResync wipes and
// redraws the chat, notice included) or a window that simply was not there when
// the compaction started. `compacting` is the truth of "is it running"; the
// events set it, refreshState sets it from get_state().isCompacting (the same
// authority that re-raises the busy line mid-turn), and the history redraw calls
// this after the wipe. Idempotent by isConnected: raising it twice is a no-op.
function syncCompactNotice(txt) {
  if (txt) compactTxt = txt;
  if (compacting) {
    // the same rule as the busy line: a poll or an event that lands before any
    // history exists does not paint, it only records the truth — the redraw raises
    // the line below the history, which is where a running compaction belongs
    if (!chatDrawn) return;
    if (!compactNotice || !compactNotice.isConnected) {
      compactNotice = warnMsg(compactTxt || T('compact_running_state'));
      compactNotice.dataset.kind = 'compact_running';   // the test and a
      // later clear can point at exactly this line
    }
  } else if (compactNotice) {
    fadeMsg(compactNotice, 0);        // its fade starts the moment it ends
    compactNotice = null;
    compactTxt = '';                  // the reason word belongs to that compaction
  }
}
// pi's file stores a tool call (inside the assistant message) and its result (a
// separate toolResult message), but live on screen they are ONE card. History
// used to render two cards («bash» + «resultado»), so a reload did not look like
// what the reader had watched. HIST_CARDS lets the result find its call;
// HIST_ORPHANS is the reverse case: the result got rendered first (the pager
// loads the live window before the older turns), and is moved up when the call
// finally appears.
let HIST_CARDS = new Map(), HIST_ORPHANS = new Map();
function appendLive(delta, ci) {
  if (!liveAssistantEl) startLive();
  if (ci != null) liveAssistantEl.__idx = ci;   // which content block this bubble IS: the
  // fold restore needs it to merge into the right bubble instead of guessing
  liveText += delta;
  if (!liveRaf) liveRaf = requestAnimationFrame(() => {
    liveRaf = 0;
    liveAssistantEl.__raw = liveText;      // this segment's raw text, for the dup rule
    renderMd(liveAssistantEl.querySelector('.md'), liveText);
    smartScroll();
  });
}
function finalizeLive(fullText, usage, dur, ts) {
  if (liveRaf) { cancelAnimationFrame(liveRaf); liveRaf = 0; }
  if (!liveAssistantEl) return;
  if (fullText != null) liveText = fullText;
  renderMd(liveAssistantEl.querySelector('.md'), liveText);
  const el = liveAssistantEl, txt = liveText, d = dur ?? (liveStartTs ? Date.now() - liveStartTs : null);
  el.__liveText = true; el.__raw = liveText;   // the raw of THIS segment (fullText is only
  // passed when the message had a single one; a split message finalizes segment by segment)
  addKebab(el, () => ({ copy: txt, usage: (el.__k && el.__k.usage) || usage || null,
                        durationMs: d, time: ts || null }));
  lastLiveBubble = el;
  liveAssistantEl = null; liveText = ''; liveStartTs = 0;
}
// pi's `*_end` events carry the AUTHORITATIVE content of the block: the bridge's LiveFold
// replaces its buffer with it, and `endThinking` has always replaced a reasoning bubble
// with it. The TEXT half of that rule was missing, and it is the half the phone reported
// («a bolha que está a ser escrita aparece sem o texto anterior»): a page that joined a
// message mid-block holds only its TAIL, and the bridge often has nothing left to give by
// the time that page asks — redrawing a long chat outlives the block, and the fold is
// dropped at `message_end` (measured on the real session: 40 of 49 asks answered
// «parts=0», while the fold was full whenever a poll landed mid-block). `message_end`
// cannot repair it either: with more than one segment it must NOT paste the whole message
// text. text_end is the only witness left that is not a clock, a guess or a redraw.
function closeLiveTextBlock(idx, content) {
  if (typeof content !== 'string' || !content) return;
  const el = (liveAssistantEl && liveAssistantEl.__idx === idx && liveAssistantEl.__msg === liveMsgEpoch)
    ? liveAssistantEl
    : (lastLiveBubble && lastLiveBubble.__idx === idx && lastLiveBubble.__msg === liveMsgEpoch)
      ? lastLiveBubble : null;
  if (!el) return;
  const ours = (el.__raw || '').replace(/\s+$/, ''), full = content.replace(/\s+$/, '');
  // ours must be the TAIL of what pi says the block is: the only shape in which the
  // authoritative text is a repair. Anything else and ours stays — taking words off the
  // screen while pi writes them is the one thing this machinery may not do.
  if (ours && full.slice(full.length - ours.length) !== ours) return;
  if (el === liveAssistantEl && liveRaf) { cancelAnimationFrame(liveRaf); liveRaf = 0; }
  el.__raw = content;
  if (el === liveAssistantEl) liveText = content;
  renderMd(el.querySelector('.md'), content);
  smartScroll();
}
// close the text segment that is open, so a card/bubble appended after it keeps
// the order pi actually produced (text → tool → text)
function closeLiveSegment() {
  if (!liveAssistantEl) return;
  finalizeLive();
  liveSplit++;
}

// --- live thinking (thinking_start / thinking_delta / thinking_end), with markdown
const liveThinking = new Map();   // contentIndex -> {el, text, raf}
function thinkIdx(am) { return am.contentIndex ?? 0; }
function addThinkingMd(text, usage, dur, ts) {
  const el = document.createElement('div');
  el.className = 'msg thinking';
  // born closed = born unseen: the markdown (and the .md that holds it) waits
  // for the first open, exactly like a closed tool card's boxes
  el.innerHTML = `<details ${keepThinkOn() ? 'open' : ''}><summary><span class="ic" aria-hidden="true">💭</span> <span class="tlbl"></span></summary><div class="dbody">${keepThinkOn() ? '<div class="md"></div>' : ''}</div></details>`;
  putLbl(el.querySelector('summary .tlbl'), 'reasoning', null, true);
  ariaName(el.querySelector('summary'), el.querySelector('summary .tlbl'));
  el.__lazy = { kind: 'thinking', text };          // the markdown waits for the first open
  el.__raw = text;      // survives materialize (which drops __lazy): the dup rule needs the raw
  chat.appendChild(el);
  const det = el.querySelector('details');
  if (keepThinkOn()) materialize(el);              // born open = born seen: paint it now
  // history reasoning is born closed; the redraw rule may open it (tail or on screen) and the
  // observer takes it back as it leaves the window. With «always show reasoning» on, nothing
  // may ever close it — that is what the option says, so it never enters the automatic world
  // at all (bubbleDoors, and the why lives there).
  bubbleDoors(el, det, { paint: () => materialize(el), noAutoClose: keepThinkOn });
  addKebab(el, () => ({ copy: text, usage: usage || null, durationMs: dur, time: ts || null, tpsReasoning: true }));
  smartScroll();
  return el;
}
function startThinking(idx) {
  const el = document.createElement('div');
  el.className = 'msg thinking';
  el.innerHTML = `<details open><summary><span class="ic" aria-hidden="true">💭</span> <span class="tlbl"></span></summary><div class="dbody"><div class="md"></div></div></details>`;
  putLbl(el.querySelector('summary .tlbl'), 'reasoning', null, true);
  ariaName(el.querySelector('summary'), el.querySelector('summary .tlbl'));
  el.__start = Date.now();
  turnThink.push(el);
  attachLive(el, true);
  liveThinking.set(idx, { el, text: '', raf: 0 });
  // the same three doors as a history reasoning bubble (bubbleDoors): without them a bubble
  // that was born live is invisible to the redraw rule and to the header's bulk verbs, and it
  // never enters the automatic world — so nothing may close it behind the reader either, which
  // is the one kind of bubble that used to stay open forever. No `paint`: this body was never
  // lazy, it was painted as it streamed.
  const det = el.querySelector('details');
  bubbleDoors(el, det, { noAutoClose: keepThinkOn });
}
function appendThinking(idx, delta) {
  if (!liveThinking.has(idx)) startThinking(idx);
  const e = liveThinking.get(idx);
  e.text += delta;
  if (!e.raf) e.raf = requestAnimationFrame(() => {
    e.raf = 0;
    renderMd(e.el.querySelector('.md'), e.text);
    smartScroll();
  });
}
function endThinking(idx, content) {
  const e = liveThinking.get(idx);
  if (!e) { if (content) addThinkingMd(content); return; }
  if (e.raf) cancelAnimationFrame(e.raf);
  if (content != null) e.text = content;
  renderMd(e.el.querySelector('.md'), e.text);
  e.el.__end = Date.now();
  addKebab(e.el, () => {
    const d = (e.el.__end && e.el.__start) ? e.el.__end - e.el.__start : null;
    return { copy: e.text, usage: e.el.__k ? e.el.__k.usage : null, durationMs: d, time: e.el.__start || null, tpsReasoning: true };
  });
  // closes at the end, unless the option says otherwise — or it is the tail,
  // which is where the reader looks next
  e.el.querySelector('details').open = keepThinkOn() || isTail(e.el);
  liveThinking.delete(idx);
}
function endAllThinking() {
  for (const e of liveThinking.values()) e.el.querySelector('details').open = keepThinkOn() || isTail(e.el);
  liveThinking.clear();
}

// ---------------------------------------------------------------- SSE events
let sse = null, lastEventAt = Date.now();
// The server pings every 15s, so a stream that says nothing for three ping
// intervals is lying: after a phone freeze the socket stays "open" forever.
const SSE_SILENCE = 45000;
// A link that is still handshaking is not a dead one. EventSource starts in
// CONNECTING, and on a thaw several supervisors run in the same breath (the
// resume handlers plus the 8s tick, whose timer expired while the page was
// frozen): each one saw readyState != OPEN, closed the link that was being built
// and built another — three «a reiniciar a ligação» lines for one moment, plus
// the socket churn to match. Give the handshake a grace window, then judge.
const SSE_CONNECT_GRACE = 15000;
let sseSince = Date.now();
const sseStale = () => {
  if (!sse) return true;
  if (sse.readyState === EventSource.CONNECTING) return Date.now() - sseSince > SSE_CONNECT_GRACE;
  return sse.readyState !== EventSource.OPEN || Date.now() - lastEventAt > SSE_SILENCE;
};
// CLIENT_ID (declared further down, near the prompt echo) is reused here: over
// the SSH tunnel every window looks like 127.0.0.1, so the log has to say WHICH
// window (re)built the link, and for what reason.
function connectEvents(why) {
  lastEventAt = Date.now();
  sseSince = lastEventAt;
  sse = new EventSource('/api/events?c=' + CLIENT_ID + '&why=' + encodeURIComponent(why || 'load'));
  sse.onmessage = ev => handlePiEvent(JSON.parse(ev.data));
  // EventSource retries by itself, but it can also give up, and a half-open
  // socket never errors at all — both cases end up in the supervisor below.
  sse.onerror = () => setOffline(sse && sse.readyState === EventSource.CLOSED ? T('offline') : T('reconnecting'));
}
// This is what used to be missing: the recovery used to be gated on "something is
// in flight" (streaming || busyEl || runningExec || liveThinking), so a link that
// died while pi was IDLE — the ordinary phone-sleep case — was never rebuilt: the
// status dot kept saying "pi ativo" because it had been painted before the freeze,
// and the page sat there looking fine forever. The supervisor cares only about the
// link, never about the activity.
let resyncOnHello = null;   // a rebuild is waiting for its link to prove itself
function superviseSSE(resync, why) {
  if (!sseStale()) return false;
  if (sse) { try { sse.close(); } catch {} }
  connectEvents(why);        // 'tick' / 'visible' — the log never invents a reason
  // NOT fullResync() right here: the new EventSource is still handshaking, and
  // command answers travel back over the SSE. A redraw asked now can be answered
  // into a link that is not open yet — delivered to nobody — which is what left
  // the chat stale next to a healthy connection. The `hello` of the new link runs
  // it instead (see handlePiEvent).
  if (resync) resyncOnHello = (typeof resync === 'string') ? resync : true;
  flashTemp(T('resync_reconnect'), 'resync');   // one place says it, so both callers agree
  return true;
}
// Every 8s, whether or not anything is in flight, and whether or not the page is
// visible: a hidden-but-alive page (the common case when the bell's silent
// oscillator keeps the freezer away) must still have a live link, or the reply
// that finished in the background is never seen — and no chime, no vibration,
// no notification. A frozen page runs no timers at all, so this costs nothing
// there; the resume paths (visibilitychange, pageshow) cover that case instead.
setInterval(() => { superviseSSE(true, 'tick'); }, 8000);
// Heartbeat. A page cannot measure its own unconsciousness, so the server keeps
// the clock: every 5s we say "still here", and the GAP is what tells the two
// worlds apart — a frozen page stops beating and resumes (a link to fix), a
// discarded renderer stops beating for good (a page that must be reloaded, and
// nothing in this file could have helped). Not through api(): a failed beat is
// not an offline banner, it is just a gap in the record.
setInterval(() => {
  fetch('/api/beat', { method: 'POST', headers: { 'content-type': 'application/json' },
    // the window's own id: over the tunnel every client IS 127.0.0.1, so without
    // it the server cannot tell which window stopped beating (a frozen phone and
    // a used laptop look identical in the log — and would look identical to a
    // push that decided not to fire)
    body: JSON.stringify({ c: CLIENT_ID, lang: LANG }), keepalive: true }).catch(() => {});
}, 5000);
// regaining the network: force the next tick to see the link as stale
window.addEventListener('online', () => { lastEventAt = 0; });
// when the phone screen comes back, the SSE link may have stayed "half-open"
// (the browser does not even notice) and tool cards keep counting forever.
// Once visible again: check state; if the stream is stale, recreate the
// connection and resync from history.
function onVisibleAgain() {
  if (superviseSSE(true, 'visible')) return;   // the notice comes from inside it
  // the link was healthy the whole time: just reconcile what the page thinks
  const sentAt = Date.now();
  postCommand({type: 'get_state'}, r => {
    if (!r.success) return;
    streaming = !!r.data.isStreaming;
    updateSendBtn();
    wakeHold(streaming);   // the window came back: re-ask, the UA had taken it
    if (!streaming) { hideBusy(); finalizeLive(); endAllThinking(); closeAllTools(); }
    else showBusy();   // the turn outlived the freeze: the line must be back
    // …and so must the 🗜 one: a compaction runs for minutes, and the window that
    // watched it freeze may have been opened after it started. Same staleness
    // rule as refreshState: an event this page already saw outranks this answer.
    if (sentAt >= compactEventAt) compacting = !!r.data.isCompacting;
    syncCompactNotice();
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') onVisibleAgain();
});
// Android brings a frozen tab back from the back/forward cache: no script ran,
// and visibilitychange may never fire — pageshow with persisted is the only word.
window.addEventListener('pageshow', (e) => { if (e.persisted) onVisibleAgain(); });
function handlePiEvent(e) {
  clearOffline();   // any arriving event proves the connection is alive
  lastEventAt = Date.now();
  switch (e.type) {
    case 'webpi': return onBridgeEvent(e);
    case 'response': {

      const h = pending.get(e.id);
      if (h) { pending.delete(e.id); h(e); }
      else if (!e.success) flash(T('command_failed', { err: e.error || e.command }));
      break;
    }
    case 'agent_start':  streaming = true; updateSendBtn(); showBusy(); wakeHold(true); break;
    case 'agent_settled': {
      const wasRun = streaming;
      streaming = false; hideBusy(); finalizeLive(); endAllThinking(); closeAllTools(); updateSendBtn();
      liveMsgEls = [];      // the turn is over: whatever it made is in the history
      wakeHold(false);   // the answer is in: the screen may sleep again
      refreshState();
      // a real finished run — not resumes or event replays. An aborted turn
      // arrives marked (webpiAborted): the human ended it on purpose, on some
      // window, and nobody wants a bell for stopping something themselves
      if (wasRun && !e.webpiAborted) ding();
      if (activeCwd) loadSessions(activeCwd);
      break;
    }
    case 'message_start': {
      // pi numbers the content blocks of every assistant message from 0. Everything this
      // page knows about block starts belongs to ONE message, so this is where the record
      // turns over — and where a bubble of the previous message stops being a candidate
      // for this message's blocks (see closeLiveTextBlock).
      if ((e.message || {}).role === 'assistant') {
        liveMsgEpoch++; liveStarts.clear(); liveMidBlock = false;
      }
      break;
    }
    case 'message_update': return onAssistantUpdate(e);
    case 'message_end': return onMessageEnd(e);
    case 'tool_execution_start': {
      hideBusy();
      let entry = liveTools.get(e.toolCallId);
      if (!entry) { closeLiveSegment(); entry = makeToolEntry(e.toolCallId, e.toolName || 'tool', e.args, true, { key: 'running' }); }
      if (entry && !entry.execStart) {
        entry.execStart = Date.now();
        runningExec.add(entry);
        if (!entry.done) setStat(entry.el.querySelector('.tstat'), { key: 'running', tail: ' 0s' });
      }
      break;
    }
    case 'tool_execution_update': {
      const entry = liveTools.get(e.toolCallId);
      if (entry && !entry.done) {
        setOut(entry.el.querySelector('.tres'), tailClip(toolResultText(e.partialResult), TAIL_CAP), true);
        smartScroll();
      }
      break;
    }
    case 'tool_execution_end': {
      if (completedIds.has(e.toolCallId)) break;
      let entry = liveTools.get(e.toolCallId);
      if (!entry) entry = makeToolEntry(e.toolCallId, e.toolName || 'tool', e.args, true, '');
      if (entry) toolDone(entry, e.isError, e.durationMs, e.result);
      // the turn is still open (agent_settled has not arrived): a tool that
      // just ended must not leave the screen silent without an indicator —
      // the grace window keeps this from winking when the next delta is quick
      if (streaming) showBusy();
      break;
    }
    case 'compaction_start': {
      const rk = 'reason_' + e.reason;
      const por = (I18N[LANG] && I18N[LANG][rk]) || I18N.pt[rk] || e.reason;
      compacting = true; compactEventAt = Date.now();
      // this one stays while the compaction runs (it explains why answers are
      // slow) and is taken out when it ends — it must not litter the chat
      syncCompactNotice(T('compact_running', { reason: por }));
      break;
    }
    case 'compaction_end': return onCompactionEnd(e);
  }
}

// --- the four biggest handlers, moved out of handlePiEvent on 2026-11-23 BYTE FOR BYTE:
// only a `break` became a `return` — and a case `break` was the END of that body, with nothing
// after the switch, so a `return` is the same instruction. Nothing else in them changed.
// What stays in the dispatcher is deliberate: clearOffline() and lastEventAt are what make a
// LINK count as alive (sseStale reads lastEventAt), so no handler may become that place.

function onBridgeEvent(e) {
  // the bridge's own events (invented by server.py, not by pi)
      if (e.event === 'hello') {
        updateStatus(e.running, e.cwd, e.sessionPath);
        if (resyncOnHello !== null) {   // the link proved itself: redraw from disk
          const note = resyncOnHello === true ? '' : resyncOnHello;
          resyncOnHello = null;
          fullResync(note, 'resync_note');
        }
        if (e.running && !sessionLoaded) sessionReady();  // adopt an already-live process (e.g. SSE reconnect)
        // always resume when a saved session exists and pi is down —
        // also after reconnects (server restart), unless a manual stop
        if (!e.running && !userStopped && !launchInFlight) {
          const st = loadState();
          if (st.cwd) {
            flashTemp(T('resuming'), 'resuming');
            launch(st.cwd, st.session);
          }
        }
      }
      else if (e.event === 'launched') {
        const changed = e.cwd !== activeCwd || (e.sessionPath || null) !== (activeSession || null);
        updateStatus(true, e.cwd, e.sessionPath);
        if (!sessionLoaded || changed) fullResync(T('session_started', { cwd: e.cwd }), 'session_started');
      }
      else if (e.event === 'resync_required') fullResync();
      else if (e.event === 'ping') { /* only for updating lastEventAt (connection liveness); nothing else to do */ }
      else if (e.event === 'peer_prompt') {
        // a prompt/steer typed in ANOTHER window (phone↔PC sync): render it
        // here too; the sender itself gets the echo but ignores it by id
        if (e.client === CLIENT_ID) return;   // this window typed it: its own bubble is already on screen
        const label = e.kind === 'steer' ? T('who_user_steer') : T('who_user');
      const labelKey = e.kind === 'steer' ? 'who_user_steer' : 'who_user';
        const el = addMsgMd('user', label, e.message, labelKey);
        el.__ts = Date.now();
        appendImgs(el, e.images || []);
        addKebab(el, () => ({ copy: e.message, time: Date.now() }));
        forceScroll(el);
      }
      else if (e.event === 'process_exit') { updateStatus(false); hideBusy(); finalizeLive(); endAllThinking(); closeAllTools(); liveMsgEls = []; flash(T('pi_exited', { code: e.exitCode })); }
      else if (e.event === 'stderr') console.warn('[pi stderr]', e.line);
      
}

function onAssistantUpdate(e) {
  // pi's assistant-message stream: text, reasoning and tool-call blocks, in pi's order

      const am = e.assistantMessageEvent;
      if (!am) return;   // (was a case `break`: it ended the body, and nothing followed the switch)
      hideBusy();   // the first sign of content appeared
      if (!liveStartTs) liveStartTs = Date.now();   // timing starts at the message's first signal
      if (am.type === 'text_start') liveStarts.add(am.contentIndex ?? 0);
      else if (am.type === 'text_delta') {
        // a delta for a block whose *_start never reached this page: it joined that block
        // mid-way, so what it holds is a tail. Recorded, never acted on here — the only
        // thing it may change is whether the file is allowed to replace this page's tail
        // when the message ends (restoreLiveTurn), and that is the honest signal for the
        // case where the bridge's fold is already gone.
        if (!liveStarts.has(am.contentIndex ?? 0)) liveMidBlock = true;
        appendLive(am.delta, am.contentIndex);
      }
      else if (am.type === 'text_end') closeLiveTextBlock(am.contentIndex ?? 0, am.content);
      else if (am.type === 'thinking_start') { liveStarts.add(thinkIdx(am)); closeLiveSegment(); startThinking(thinkIdx(am)); }
      else if (am.type === 'thinking_delta') {
        if (!liveStarts.has(thinkIdx(am))) liveMidBlock = true;
        appendThinking(thinkIdx(am), am.delta);
      }
      else if (am.type === 'thinking_end') endThinking(thinkIdx(am), am.content);
      else if (am.type === 'toolcall_start') {
        // the card is born when the model starts writing the args JSON
        closeLiveSegment();
        const id = am.id || ('anon' + (++cmdId));
        const entry = makeToolEntry(id, am.toolName || 'tool', null, true, { key: 'preparing' });
        liveBuild.set(thinkIdx(am), entry);
      }
      else if (am.type === 'toolcall_delta') {
        const entry = liveBuild.get(thinkIdx(am));
        if (entry && !entry.done) {
          entry.raw = (entry.raw || '') + am.delta;
          if (!entry.raf) entry.raf = requestAnimationFrame(() => {
            entry.raf = 0;
            const ta = entry.el.querySelector('.targs');
            if (ta) {
              // the model types the args JSON at the END of it, so show the
              // tail inside the box and keep the newest line in sight
              const cmd = SHELL_TOOLS.has(entry.name) ? partialCommand(entry.raw) : null;
              const doc = DOC_TOOLS.has(entry.name) ? partialString(entry.raw, 'content') : null;
              if (cmd != null) {
                setOut(ta, tailClip(cmd, TAIL_CAP), true);
                cardLabel(entry.el, 'command', partialTimeout(entry.raw));
              } else if (doc != null) {
                // the file is written top-down, so the newest text is at the end of
                // the fragment: follow its tail while it grows (applyToolArgs puts the
                // whole file back at the top the moment the args are complete)
                setOut(ta, tailClip(doc, TAIL_CAP), true);
                cardLabel(entry.el, 'content');
              } else if (FIELD_ARGS[entry.name] && paintFieldsDraft(entry.el, entry.name, entry.raw)) {
                // a scalar-only tool is shown as its labelled rows as far as they go
              } else if (EDIT_TOOLS.has(entry.name) && paintEditDraft(entry.el, entry.raw)) {
                // an edit is shown as its two blocks as far as they go, never as the JSON
                // around them (paintEditDraft wrote the box and put the caption on it)
              } else {
                setOut(ta, tailClip(entry.raw, TAIL_CAP), true);
              }
              smartScroll();
            }
          });
        }
      }
      else if (am.type === 'toolcall_end') {
        const tc = am.toolCall || {};
        const entry = liveTools.get(tc.id) || liveBuild.get(thinkIdx(am));
        if (entry) {
          entry.name = tc.name || entry.name;
          entry.args = tc.arguments ?? {};
          entry.el.querySelector('summary b').textContent = entry.name;
          if (entry.el.querySelector('.targs')) applyToolArgs(entry.el, entry.name, entry.args);
          // the body just replaced a streamed tail: the box height changed, so
          // realign the page with the bottom (measured: 2070px of drift here)
          smartScroll();
        }
        liveBuild.delete(thinkIdx(am));
      }
      
}

function onMessageEnd(e) {
  // a message closed: from here it IS in get_messages, and the file is the authority

      const m = e.message;
      // only real content hides "processing" — system/user do not count
      if (m?.role === 'assistant' || m?.role === 'toolResult') hideBusy();
      if (m?.role === 'assistant') {
        // from now on this message IS in get_messages: a bubble of it that was still
        // parked must never be put back later, or the words would be read twice
        liveMsgEls = [];
        if (m.usage) LAST_USAGE = m.usage;
        const full = (m.content || []).filter(p => p.type === 'text').map(p => p.text).join('');
        finalizeLive(liveSplit ? undefined : (full || undefined), m.usage,
                     liveStartTs ? Date.now() - liveStartTs : null, m.timestamp);
        if (liveSplit && lastLiveBubble && m.usage) lastLiveBubble.__k = { usage: m.usage };  // tokens land on the last segment
        liveSplit = 0;
        // We joined this message in flight, so our copy is a tail: the message just became
        // the file's, and the file has the front we never got. Redraw quietly (no notice:
        // nothing went wrong from the reader's side) and let the dedupe/atomic swap replace
        // the tail bubbles with the whole text. Without this, a mid-turn reload that lands
        // in a message that then finishes shows a bubble starting mid-sentence for the rest
        // of the session — measured on the phone, 12:46/12:47.
        // Settle from the file whenever this page holds a block it never saw begin: the
        // fold may answer empty (its usual answer mid-redraw), answer LATE, or answer about
        // a NEWER message than ours — in all three the file is the only witness and this
        // message has just closed, so it is in it.
        if (liveJoinedMid) { liveJoinedMid = false; fullResync(); }
        liveMsgEpoch++; liveStarts.clear(); liveMidBlock = false;
        for (const el of turnThink) el.__k = { usage: m.usage };   // tokens also shown in the reasoning ⋯ menu
        turnThink = [];
        liveStartTs = 0;
        for (const part of (m.content || [])) {
          if (part.type === 'toolCall' || part.type === 'tool_use') {
            const id = part.id || part.toolCallId || ('anon' + (++cmdId));
            makeToolEntry(id, part.name || 'tool', part.arguments ?? part.input, true, { key: 'running' });
          }
        }
        endAllThinking();
      } else if (m?.role === 'toolResult') {
        const id = m.toolCallId;
        if (id && liveTools.has(id)) {
          toolDone(liveTools.get(id), m.isError, undefined, m.content);
        } else {
          const out = (m.content || []).map(p => p.text ?? '').join('\n');
          if (out) {
            const el = toolCard('resultado', null, false, null, 'lbl_result');
            el.__ts = m.timestamp;
            histResult(el, out);
          }
        }
      }
      // The sidebar's numbers (tokens in/out · context %) used to wait for
      // agent_settled — the WHOLE turn. Usage is a per-MESSAGE fact: pi persists the
      // entry (and so the stats) synchronously right after emitting message_end, before
      // the browser's next command could even be answered, so asking here paints the %
      // at the end of every bubble's message, not only at the end of the turn.
      if (m && (m.role === 'assistant' || m.role === 'toolResult')) fetchStats();
      // a message that ends mid-turn leaves the screen quiet (pi is thinking,
      // the next call is being built): re-raise the line — showBusy's grace
      // window is what keeps fast turns from ever seeing it
      if (streaming) showBusy();
      
}

function onCompactionEnd(e) {
  // the compaction is over: the notice goes away and the cut gets its divider

      compacting = false; compactEventAt = Date.now();
      syncCompactNotice();
      const r = e.result;
      if (e.errorMessage) warnTemp(T('compact_failed_msg', { err: e.errorMessage }), 'compact_failed');
      else if (e.aborted) warnTemp(T('compact_aborted'), 'compact_aborted');
      else if (r) {
        warnTemp(T('compact_done', { before: fmt(r.tokensBefore), after: fmt(r.estimatedTokensAfter) }), 'compact_done');
        // the cut is real now, so mark it where it happened — the same divider
        // the pager draws for a compaction read back from the file. Otherwise
        // the marker only shows up after a reload, and the reader wonders where
        // the boundary went.
        chat.appendChild(compactCard({ summary: r.summary, tokensBefore: r.tokensBefore }));
        smartScroll();
        // everything above the cut is on screen: if this session had no marker
        // at its top yet (never compacted before), it can now say where it starts
        if (!FRONTIER) setupFrontier(false);
      } else {
        warnTemp(T('compact_end'), 'compact_end');
      }
      refreshState();
      
}


// ---------------------------------------------------------------- jump between my messages
// One feature, ONE list, two triggers, one per tier (the rules live in app.css:
// a chip in the header's right-hand group on a wide window, a third FAB in the
// rail on a phone — centred on the chat, not on the window). The list is a
// MODAL: #navBack dims the page and fades in with it, the trigger that opened it
// fades out, and it comes back when the list closes. Closing has exactly two
// doors besides a choice: the backdrop (the outside) and Esc. v1 is navigation
// only — jumping back into an old prompt to edit it would hang a «↖ usar» action
// off this same list and is a separate decision, not a missing piece of this one.
const navPop = $('navPop'), navBack = $('navBack');
let navListEl = null;      // the rows' scroller of the CURRENT build (markMore's door)
// A resize/rotate while the list is open changes how much is cut off without any
// scroll event, so the cue is re-derived from the box itself.
new ResizeObserver(() => {
  if (navOpen() && navListEl && navListEl.isConnected) markMore(navListEl);
}).observe(navPop);
const navOpen = () => navBack.classList.contains('show');
// the loaded bubbles that I (the human) sent, in DOM order: a steered turn is
// mine too — the bubbles are identical, only the header's words differ
const myMsgs = () => [...chat.querySelectorAll('.msg.user')];
// the row's text is the reader's own words: the first line, cut short. Never
// re-translated — a language swap rebuilds the popup's CHROME and leaves these
// bytes alone (the lang rule), and the pager row re-derives its own label.
// How long an excerpt may be. It is a question of the WIDTH tier, not of taste: the
// CSS clamps the row to one line on the phone tier and to two on a wide window (see
// the #navPop note), and text sliced for one line and then clamped to two is text
// that can never reach its second line. So the two gates read the same media query.
// Measured, not guessed: ~69 characters fit one 12.5px line of a 460px popup, so the
// wide cap is what fills two of them.
const EXCERPT_NARROW = 90, EXCERPT_WIDE = 200;
function navWide() { return window.matchMedia('(min-width: 761px)').matches; }
function navExcerpt(el) {
  function navCap() { return navWide() ? EXCERPT_WIDE : EXCERPT_NARROW; }
  const md = el.querySelector('.md');
  const t = (md ? md.textContent : el.textContent).replace(/\s+/g, ' ').trim();
  if (t) {
    const cap = navCap();
    return t.length > cap ? t.slice(0, cap - 1).trimEnd() + '…' : t;
  }
  // an image-only message has no words to quote: say so, do not print a blank row
  el.__navImg = !!el.querySelector('img.att');
  return el.__navImg ? T('nav_img_only') : '—';
}
// how many older turns the pager can still bring in (0 = none; -1 = a pager
// exists but nobody has counted them yet — get_entries has not been asked).
// updateNav() reads this too: a single loaded message with older ones hidden is
// still a conversation worth jumping through (see the note there).
function navHidden() {
  if (!FRONTIER || FRONTIER.classList.contains('end')) return 0;
  return BRANCH ? BRANCH.slice(0, BRANCH_CUT).filter(e => e.type === 'message').length : -1;
}
function buildNav() {
  function jumpToMsg(el) {
    if (!el || !el.isConnected) return;
    // an upward move is a human scroll, so the pin lets go BEFORE the glide (the
    // ResizeObserver and the scroll handler would otherwise yank the reader back
    // down as soon as anything grows under them)
    stickBottom = false;
    closeNav();
    const cr = chat.getBoundingClientRect(), r = el.getBoundingClientRect();
    // the lead: a bubble header pins at top:10px and its plate reaches --radius
    // (10px) ABOVE it, so landing flush with the chat's top edge parks the target's
    // own bar under that plate — the pulse would point at a cut header. 24px leaves
    // the bar and its rounded corners fully on screen.
    const LEAD = 24;
    chat.scrollTo({ top: Math.max(0, chat.scrollTop + (r.top - cr.top) - LEAD),
                    behavior: 'smooth' });
    updateFabs();
    el.classList.add('jump');                      // the lightbox jump's pulse
    setTimeout(() => el.classList.remove('jump'), 1400);
  }
  navPop.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'navhead';
  const hl = document.createElement('span');
  hl.textContent = T('nav_title');
  const cn = document.createElement('span');
  cn.className = 'navcount';
  cn.textContent = myMsgs().length;      // a number, at the right of the head
  head.append(hl, cn);
  navPop.appendChild(head);
  // the rows live in their OWN scroller, a sibling of the head: the caption then
  // cannot scroll away and the scrollbar runs beside the rows, stopping at the
  // head's bottom instead of climbing the whole box (see the #navPop rule). The
  // wrapper holds the two cut-off cues, which must be SIBLINGS of the scroller —
  // a sticky pseudo or a mask inside a scroll container makes Chromium lose the
  // clip and the rows get painted outside the box (see the tool-box note).
  const wrap = document.createElement('div');
  wrap.className = 'navscroll';
  const list = document.createElement('div');
  list.className = 'navlist';
  const cueB = document.createElement('i'); cueB.className = 'tfade';
  const cueT = document.createElement('i'); cueT.className = 'tfade up';
  wrap.append(list, cueT, cueB);
  navPop.append(head, wrap);
  list.onscroll = () => markMore(list);
  navListEl = list;
  const hidden = navHidden();
  if (hidden !== 0) {
    // the pager lives in the popup too, as its FIRST row: tapping it runs the
    // real loadOlder and the list grows in place under it (each inserted batch
    // is a chat mutation, and the chat MutationObserver rebuilds this list)
    const r = document.createElement('button');
    r.type = 'button'; r.className = 'navrow load';
    // the count is what makes repeated taps read as progress, not as a hang; the
    // plural comes from PL, never from a conditional at the call site. Until the
    // first click nothing knows the count, so the row says only that older turns
    // exist — the same pair of statements the frontier marker itself uses.
    // (and like a frontier label, it is chrome: the next swap re-words it)
    const x = document.createElement('span'); x.className = 'nx';
    x.textContent = hidden > 0 ? PL('nav_load', hidden, { n: hidden }) : T('compact_more');
    r.appendChild(x);
    r.onclick = () => loadOlder();
    list.appendChild(r);
  }
  for (const el of myMsgs()) {
    const r = document.createElement('button');
    r.type = 'button'; r.className = 'navrow';
    const x = document.createElement('span'); x.className = 'nx';
    x.textContent = navExcerpt(el);
    const t = document.createElement('span'); t.className = 'nt';
    // the SAME rule as the phone list: one formatter, one rule, whatever the width
    t.textContent = el.__ts ? fmtTs(el.__ts) : '';
    r.append(x, t);
    r.onclick = () => jumpToMsg(el);
    list.appendChild(r);
  }
  // the cues are right the moment the list exists: it opens at the top, so the
  // top cue must already be invisible and the bottom one on (markMore is the one
  // place every scroller in this app passes through, boxes and lists alike)
  markMore(list);
}
function openNav() { hideKMenus(); buildNav(); navBack.classList.add('show'); }
function closeNav() { navBack.classList.remove('show'); }
// The gate: the trigger is not dimmed, it is simply not there when the list would
// have nothing to say. Rebuilt from the chat, never cached: the chat
// MutationObserver and the language switch call this right next to
// updateGalleryBtn().
function updateNav() {
  const n = myMsgs().length, hidden = navHidden();
  // «fewer than two of mine on screen» is NOT «nowhere to jump»: a compaction
  // legitimately cuts the live window mid-conversation, so the loaded count is an
  // artifact of where the cut landed. Measured live on the real session — 1 of my
  // messages on screen, 106 hidden behind the pager, chip and FAB both away — and
  // the user read it as «o botão desapareceu» when nothing had broken but the
  // history had moved under it. So the rule is about what the list could offer,
  // not about how much of it is already visible: jumpable messages, or older turns
  // still to page in (whose row is the pager, and from the rail that is the only
  // door to them). Away only when there is nowhere to jump AND nothing to load.
  const on = n >= 2 || hidden !== 0;
  for (const id of ['navBtn', 'navFab']) {
    const b = $(id);
    if (b) b.classList.toggle('on', on);
  }
  if (navOpen()) { if (!on) closeNav(); else buildNav(); }
}
for (const id of ['navBtn', 'navFab']) {
  const b = $(id);
  if (b) b.onclick = () => { if (navOpen()) closeNav(); else openNav(); };
}
// The excerpt is sliced for the width tier the CSS clamps on, so a window that crosses
// that tier with the list OPEN must re-slice it — otherwise the rows keep the words of
// the line the old tier could show. (A language swap already re-runs updateNav() from
// applyI18nStatic, which is what re-words an image-only row.)
try {
  const mq = window.matchMedia('(min-width: 761px)');
  const reW = () => { if (navOpen()) updateNav(); };
  if (mq.addEventListener) mq.addEventListener('change', reW);
  else if (mq.addListener) mq.addListener(reW);
} catch (e) { /* no matchMedia: the caps fall back to the narrow one, which is what the phone shows */ }
// A click on the backdrop closes the list — the backdrop IS the outside, so no
// document-level watcher is needed (and the list itself never matches). Esc does
// the same for the keyboard.
navBack.addEventListener('click', e => { if (e.target === navBack) closeNav(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && navOpen()) closeNav(); });
// The FAB is centred on the CHAT, not on the window: main also holds the
// composer, so main's centre sits half a composer too low. --nav-top is the
// chat's centre measured inside main (the CSS default is the plain 50%), kept
// fresh by a ResizeObserver on the two boxes that move it — the chat itself and
// the composer, which grows with the draft and with a staged attachment row.
const mainEl = document.querySelector('main');
function syncFabAnchor() {
  const mr = mainEl.getBoundingClientRect(), cr = chat.getBoundingClientRect();
  mainEl.style.setProperty('--nav-top', Math.round(cr.top - mr.top + cr.height / 2) + 'px');
}
const fabRO = new ResizeObserver(syncFabAnchor);
fabRO.observe(chat); fabRO.observe($('composer'));
syncFabAnchor();

// ---------------------------------------------------------------- autocomplete /comandos
let commands = [];
const acBox = $('acBox');
function updateAc() {
  const v = $('input').value;
  const m = v.match(/^\/([\w:-]*)$/);
  if (!m || streaming) { acBox.classList.remove('show'); return; }
  const q = m[1].toLowerCase();
  const hits = commands.filter(c => c.name.toLowerCase().startsWith(q)).slice(0, 8);
  acBox.innerHTML = '';
  if (!hits.length) {
    // an empty list must not be silence: one muted line saying WHERE commands
    // come from is what turns «falta aqui algo?» into «ah, é isto»
    const el = document.createElement('div');
    el.className = 'ac-none';
    el.textContent = T('ac_hint');
    acBox.appendChild(el);
    acBox.classList.add('show');
    return;
  }
  for (const c of hits) {
    const el = document.createElement('div');
    el.className = 'ac';
    el.innerHTML = `<b>/${esc(c.name)}</b><span class="d">${esc(c.description || c.source)}</span>`;
    el.onclick = () => { $('input').value = '/' + c.name + ' '; $('input').focus(); acBox.classList.remove('show'); };
    acBox.appendChild(el);
  }
  acBox.classList.add('show');
}
$('input').addEventListener('input', () => { updateAc(); updateSendBtn(); autoGrow(); });
// the field hugs its text exactly: height = whole lines x line-height + padding,
// so the frame grows and shrinks one full line at a time. Measuring in pixels
// (scrollHeight + slack against px caps) is what left a half line visible and,
// on mobile, an empty third line under a two-line draft.
function autoGrow() {
  const t = $('input');
  const cs = getComputedStyle(t);
  const lh = parseFloat(cs.lineHeight) || 22;                       // the unit
  const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const minL = parseInt(cs.getPropertyValue('--grow-min-lines')) || 1;
  const maxL = parseInt(cs.getPropertyValue('--grow-max-lines')) || 6;
  // an empty field is minL lines, NEVER the placeholder's wrapped lines: the
  // hint is short and on purpose, but measuring it here inflated the empty box
  // into two/three lines (a tall empty field is what the user saw)
  let lines;
  if (!t.value) lines = minL;
  else {
    t.style.height = '1px';   // minimal base so scrollHeight measures real content
    // round, not ceil: the browser adds the padding twice over sometimes and a
    // 0.4px error must not buy a whole extra line
    lines = Math.round((t.scrollHeight - pad) / lh);
  }
  t.style.height = (Math.max(minL, Math.min(maxL, Math.max(1, lines))) * lh + pad) + 'px';
  // (no button to size anymore: the composer's buttons are fixed 40px circles
  // pinned to the field's bottom row, so they do not track the textarea)
}

// ---------------------------------------------------------------- UI
$('goBtn').onclick = applyPathEdit;
$('pathInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') applyPathEdit();
  // Esc backs out of the editor only: the global Esc doors (the kebab menus, the nav popup,
  // the lightbox) are bubble-phase listeners on document, so stopping here is enough to keep
  // «Esc closed my typing» from also closing something the reader never opened.
  else if (e.key === 'Escape') { e.stopPropagation(); setPathEdit(false); }
});
// the line itself: press it and it becomes the editor (pressAction, so one press is one
// action — the compat mouse tail of a touch tap must not open the editor twice)
pressAction($('pathBtn'), () => setPathEdit(true));
$('newSessBtn').onclick = () => currentDir && launch(currentDir, null);
$('newDirBtn').onclick = async () => {
  if (!currentDir) return;
  const name = prompt(T('mkdir_prompt', { dir: currentDir }));
  if (!name || !name.trim()) return;
  const r = await apiPost('/api/mkdir', { path: currentDir, name: name.trim() });
  if (r.error) flash(T('mkdir_error', { err: r.error })); else browse(currentDir, true);
};
$('sendBtn').onclick = () => {
  if (!streaming) return send('auto');          // outside a run: regular send
  forceScroll();
  if ($('input').value.trim() || attachImgs.length) return send('steer'); // running + text: redirect
  postCommand({type: 'abort'});                 // running + empty: interrupt
};
function updateSendBtn() {
  // the button is an icon: data-state picks BOTH the glyph and the colour, and
  // the words only exist as the tooltip (title) + the accessible name. Baked
  // with T() at use time, so the language switch must call this again.
  const btn = $('sendBtn');
  const hasText = !!$('input').value.trim() || !!attachImgs.length;
  const state = !streaming ? 'send' : (hasText ? 'steer' : 'stop');
  btn.dataset.state = state;
  btn.classList.remove('primary', 'amber', 'danger', 'idle');
  btn.classList.add(state === 'send' ? 'primary' : state === 'steer' ? 'amber' : 'danger');
  if (state === 'send' && !hasText) btn.classList.add('idle');   // cosmetic only
  const words = T(state === 'send' ? 'send' : state === 'steer' ? 'steer_btn' : 'interrupt_btn');
  btn.title = words;
  btn.setAttribute('aria-label', words);
}
$('input').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.isComposing) return;   // IME: composing Enter ≠ send
  if ($('enterMode').value === 'send') {
    if (!e.shiftKey) { e.preventDefault(); send('auto'); }
  } else if (e.ctrlKey || e.metaKey) {
    e.preventDefault(); send('auto');
  }
});
$('abortBtn').onclick = () => { forceScroll(); postCommand({type: 'abort'}); };
let compacting = false;
$('compactBtn').onclick = () => {
  if (compacting) return flash(T('compact_already'));
  postCommand({type: 'compact'}, r => {
    if (r.success) flashTemp(T('compact_requested'), 'compact_requested');  // a moment, not the conversation
    else flash(T('compact_failed', { err: r.error || '' }));
  });
};
$('stopBtn').onclick = () => { userStopped = true; apiPost('/api/stop', {}); };

// ---- image attachments ----
// pi's RPC carries images natively on prompt/steer as ImageContent blocks
// ({type:'image', data:<base64>, mimeType}) and stores them in history; the
// current model advertises support via get_state().model.input containing
// "image" (captured in refreshState). Images are downscaled client-side:
// vision input past ~1600px only burns context.
let MODEL_INPUT = [];
let attachImgs = [];               // {data (base64), mimeType, thumb (dataURL), name}
const ATTACH_MAX = 4;
function canVision() { return MODEL_INPUT.indexOf('image') !== -1; }
function updateAttachUI() {
  const btn = $('attachBtn');
  if (btn) {
    btn.disabled = !canVision();
    btn.title = T(canVision() ? 'attach_hint' : 'attach_novision');
    // the accessible name follows the same truth as the tooltip: a screen
    // reader must not announce "attach image" on a disabled, vision-less box
    btn.setAttribute('aria-label', T(canVision() ? 'attach_hint' : 'attach_novision'));
  }
  renderChips();
}
function renderChips() {
  const box = $('attachBox');
  box.innerHTML = '';
  box.style.display = attachImgs.length ? 'flex' : 'none';
  attachImgs.forEach((a, i) => {
    const chip = document.createElement('div');
    chip.className = 'chip';
    chip.innerHTML = `<img src="${a.thumb}" alt="" title="${T('attach_view')}"><button class="x" aria-label="${T('chip_remove')}">✕</button>`;
    chip.querySelector('img').onclick = () => openLightboxStaged(i);   // the thumb opens the stage (the X still only deletes)
    chip.querySelector('.x').onclick = () => { attachImgs.splice(i, 1); renderChips(); };
    box.appendChild(chip);
  });
}
function attachAdd(file) {
  function loadAttachedImage(src) {
  const img = new Image();
  img.onload = () => {
    const MAX = 1600;
    const sc = Math.min(1, MAX / Math.max(img.width, img.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.width * sc); cv.height = Math.round(img.height * sc);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    const thumb = cv.toDataURL('image/jpeg', 0.85);
    attachImgs.push({ data: thumb.slice(thumb.indexOf(',') + 1), mimeType: 'image/jpeg',
                      thumb, name: file.name || ('img' + (attachImgs.length + 1)) });
    renderChips();
    updateSendBtn();
  };
  img.onerror = () => warnMsg(T('attach_bad'));
  img.src = src;
  }
  if (!file || !file.type || file.type.indexOf('image/') !== 0) return;
  if (!canVision()) { warnMsg(T('attach_novision')); return; }
  if (attachImgs.length >= ATTACH_MAX) { warnMsg(T('attach_max')); return; }
  // FileReader→dataURL (not a blob: URL): the strict CSP ('self' data:)
  // blocks blob: image loads in some browsers
  const fr = new FileReader();
  fr.onload = () => { loadAttachedImage(String(fr.result)); };
  fr.onerror = () => warnMsg(T('attach_bad'));
  fr.readAsDataURL(file);
}
function appendImgs(el, imgs) {
  for (const p of imgs) {
    const im = document.createElement('img');
    im.className = 'att';
    im.src = p.thumb || ('data:' + p.mimeType + ';base64,' + p.data);
    im.alt = p.name || 'img';
    im.__msg = el;                                  // context for the lightbox
    im.onclick = () => openLightbox(im);
    el.appendChild(im);
  }
  updateGalleryBtn();
}
// lightbox: covers the whole window (sidebar included); natural size when
// small, scaled to fit otherwise; Esc or a click on the stage closes it.
// "own window" uses a blank popup + document.write: browsers block
// top-level navigation to data: URIs, but the popup inherits our CSP
// (img-src data:), so the image loads there legally.
let lbIdx = 0, lbCtxOwner = null, lbCtxT = 0, lbLastScroll = 0, lbScrollRaf = 0;
let lbStaged = false;    // true when the stage shows the composer's pending images
function lbSlideImg(i) { return $('lbTrack').children[i] && $('lbTrack').children[i].firstChild; }
function lbPreload() {   // decode only the current slide and its neighbours
  const n = $('lbTrack').children.length;
  for (let i = Math.max(0, lbIdx - 1); i <= Math.min(n - 1, lbIdx + 1); i++) {
    const img = lbSlideImg(i);
    if (img && !img.src) img.src = img.__src;
  }
}
function lbArrows() {    // disabled (not hidden) at the ends, as requested
  const n = $('lbTrack').children.length;
  $('lbPrev').classList.toggle('lb-off', lbIdx === 0);
  $('lbNext').classList.toggle('lb-off', lbIdx >= n - 1);
}
function lbCtxText() {
  const img = lbSlideImg(lbIdx);
  const owner = (img && img.__msg) || null;
  lbCtxOwner = owner;
  if (img) $('lbOpen').dataset.src = img.__src;
  let txt = '';
  if (owner) {
    const md = owner.querySelector('.md');
    txt = (md ? md.textContent : owner.textContent).trim().replace(/\s+/g, ' ');
  } else if (lbStaged) {
    // a pending image has no owning message yet — the strip quotes the draft
    // being written instead, so "i/n" reads as "image i of the ones for this text"
    txt = ($('input').value || '').trim().replace(/\s+/g, ' ');
  }
  const n = $('lbTrack').children.length;
  $('lbCtx').textContent =
    `${lbIdx + 1}/${n} · ${owner && owner.__ts ? fmtTs(owner.__ts) : '—'}` +
    (txt ? ` · "${txt.slice(0, 64)}${txt.length > 64 ? '…' : ''}"` : '');
}
function lbSetIdx(i) {
  function lbCtxFade() {   // context strip fades out, swaps, fades in
    const el = $('lbCtx');
    el.style.opacity = '0';
    clearTimeout(lbCtxT);
    lbCtxT = setTimeout(() => { lbCtxText(); el.style.opacity = '1'; }, 200);
  }
  if (i === lbIdx) return;
  lbIdx = i; lbPreload(); lbArrows(); lbCtxFade();
}
let lbTweenRaf = 0;
function lbNav(d) {      // arrows & keyboard: quick glide (~250 ms ease-out);
  const tr = $('lbTrack'); // the native smooth scrollTo is sluggish and has no knobs
  const from = tr.scrollLeft, to = (lbIdx + d) * tr.clientWidth;
  cancelAnimationFrame(lbTweenRaf);
  // mandatory snap would re-align every programmatic scroll and eat the
  // animation frame by frame: sleep it during the tween; the tween lands
  // on an exact slide multiple, so the snap has nothing to fix after
  tr.style.scrollSnapType = 'none';
  const t0 = performance.now(), DUR = 250;
  const ease = t => 1 - Math.pow(1 - t, 3);
  const step = now => {
    const t = Math.min(1, (now - t0) / DUR);
    tr.scrollLeft = from + (to - from) * ease(t);
    if (t < 1) lbTweenRaf = requestAnimationFrame(step);
    else tr.style.scrollSnapType = '';
  };
  lbTweenRaf = requestAnimationFrame(step);
}
// one common opener: the index clamp, the staged truth, the landing without
// animation. Every door into the stage (a chat image, a composer chip, the
// re-landing after a staged delete) passes here, so "opening the stage" has
// exactly one meaning
function openLightboxAt(i, staged) {
  const tr = $('lbTrack');
  lbIdx = Math.max(0, Math.min(tr.children.length - 1, i));
  lbStaged = staged;
  $('lbDel').hidden = !staged;      // delete exists only for the composer's pending
                                    // images — chat history is append-only
  $('lightbox').classList.add('show');
  tr.scrollLeft = lbIdx * tr.clientWidth;    // land without animation
  lbLastScroll = Date.now();
  lbPreload(); lbArrows(); lbCtxText();
  $('lbCtx').style.opacity = '1';
}
function openLightbox(im) {
  const srcs = Array.prototype.slice.call(chat.querySelectorAll('img.att'));
  const tr = $('lbTrack');
  tr.innerHTML = '';
  for (const s of srcs) {
    const slide = document.createElement('div');
    slide.className = 'lbSlide';
    const img = document.createElement('img');
    img.alt = ''; img.decoding = 'async';
    img.__src = s.src; img.__msg = s.__msg || null;
    slide.appendChild(img); tr.appendChild(slide);
  }
  openLightboxAt(srcs.indexOf(im), false);
}
// the same stage for the composer: a chip thumb opens the image that is
// about to be sent, and the arrows walk the WHOLE pending list. "Full size"
// here is the jpeg that will actually travel (already downscaled to 1600px),
// so what you review is exactly what pi will see.
function fillStagedTrack() {
  const tr = $('lbTrack');
  tr.innerHTML = '';
  for (const a of attachImgs) {
    const slide = document.createElement('div');
    slide.className = 'lbSlide';
    const img = document.createElement('img');
    img.alt = ''; img.decoding = 'async';
    img.__src = a.thumb; img.__msg = null;
    slide.appendChild(img); tr.appendChild(slide);
  }
  return attachImgs.length;
}
function openLightboxStaged(i) {
  if (!attachImgs.length) return;
  fillStagedTrack();
  openLightboxAt(i, true);
}
// deleting from the stage edits the composer's list (the chips repaint),
// then moves the reader where they were: the PREVIOUS image, the follower
// that shifted into place when the first one went, and when nothing is
// left the whole preview closes (there is nothing to stand on).
function lbDeleteStaged() {
  if (!lbStaged || !attachImgs.length) return;
  attachImgs.splice(lbIdx, 1);
  renderChips(); updateSendBtn();
  if (!attachImgs.length) { closeLightbox(); return; }
  const next = lbIdx > 0 ? lbIdx - 1 : 0;   // the previous image, or the follower
  fillStagedTrack();                        // that shifted into 0
  openLightboxAt(next, true);
}
$('lbDel').onclick = e => { e.stopPropagation(); lbDeleteStaged(); };
$('lbTrack').addEventListener('scroll', () => {
  lbLastScroll = Date.now();                // touch snap and smooth scrolls both feed this
  if (lbScrollRaf) return;
  lbScrollRaf = requestAnimationFrame(() => {
    lbScrollRaf = 0;
    const tr = $('lbTrack');
    lbSetIdx(Math.max(0, Math.min(tr.children.length - 1,
                                  Math.round(tr.scrollLeft / tr.clientWidth))));
  });
});
window.addEventListener('resize', () => {   // slides are viewport-wide: re-anchor
  if ($('lightbox').classList.contains('show')) $('lbTrack').scrollLeft = lbIdx * $('lbTrack').clientWidth;
});
function updateGalleryBtn() {
  const n = chat.querySelectorAll('img.att').length;
  const btn = $('galleryBtn');
  btn.disabled = n === 0;
  btn.title = n ? T('gallery_hint', { n }) : T('gallery_empty');
}
$('galleryBtn').onclick = () => {
  const first = chat.querySelector('img.att');
  if (first) openLightbox(first);
};
$('lbPrev').onclick = e => { e.stopPropagation(); if (!$('lbPrev').classList.contains('lb-off')) lbNav(-1); };
$('lbNext').onclick = e => { e.stopPropagation(); if (!$('lbNext').classList.contains('lb-off')) lbNav(1); };
// context strip: jump to the owning message (closes the lightbox, pulses it)
$('lbCtx').onclick = e => {
  e.preventDefault();
  closeLightbox();
  if (!lbCtxOwner) return;
  lbCtxOwner.scrollIntoView({ behavior: 'smooth', block: 'center' });
  lbCtxOwner.classList.add('jump');
  setTimeout(() => lbCtxOwner.classList.remove('jump'), 1400);
};
function closeLightbox() {
  $('lightbox').classList.remove('show');
  $('lbDel').hidden = true;             // the delete belongs to a staged stage only
  // free the decoded bitmaps only after the fade-out, or images blank mid-transition
  setTimeout(() => {
    if (!$('lightbox').classList.contains('show')) $('lbTrack').innerHTML = '';
  }, 200);
}
$('lbClose').onclick = closeLightbox;
$('lightbox').onclick = e => {
  if (e.target.id === 'lbOpen' || e.target.id === 'lbCtx' || e.target.closest('#lbPrev,#lbNext')) return;
  if (Date.now() - lbLastScroll < 350) return;   // a swipe just ended, not a tap
  closeLightbox();
};
document.addEventListener('keydown', e => {
  if (!$('lightbox').classList.contains('show')) return;
  if (e.key === 'Escape') closeLightbox();
  else if (e.key === 'ArrowLeft') lbNav(-1);
  else if (e.key === 'ArrowRight') lbNav(1);
});
$('lbOpen').onclick = e => {
  e.preventDefault(); e.stopPropagation();
  const src = $('lbOpen').dataset.src || '';
  const w = window.open('', '_blank');
  if (!w) return;
  w.document.write('<!doctype html><meta charset="utf-8"><title>webpi</title>' +
    '<style>html,body{margin:0;height:100%;background:#000;display:flex;align-items:center;justify-content:center}' +
    'img{max-width:100%;max-height:100vh}</style><img src="' + src + '">');
  w.document.close();
};
$('attachBtn').onclick = () => $('filePick').click();
$('filePick').onchange = e => { for (const f of e.target.files) attachAdd(f); e.target.value = ''; };
$('input').addEventListener('paste', e => {
  const cd = e.clipboardData;
  if (!cd) return;
  for (const it of cd.items)
    if (it.kind === 'file' && it.type.indexOf('image/') === 0) { e.preventDefault(); attachAdd(it.getAsFile()); }
});
// drag & drop over the whole window (count depth: dragleave fires on children too)
let dragDepth = 0;
window.addEventListener('dragenter', e => {
  if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') !== -1) {
    dragDepth++; document.body.classList.add('dropping');
  }
});
window.addEventListener('dragover', e => { if (dragDepth) e.preventDefault(); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dropping'); } });
window.addEventListener('drop', e => {
  dragDepth = 0; document.body.classList.remove('dropping');
  if (!e.dataTransfer) return;
  e.preventDefault();   // never let the browser navigate away on a file drop
  for (const f of e.dataTransfer.files) if (f.type.indexOf('image/') === 0) attachAdd(f);
});

// this window's id: the server echoes prompts/steers to every client
// (multi-device sync); we skip our own echo with it
const CLIENT_ID = Math.random().toString(36).slice(2, 10);

function send(mode) {
  const text = $('input').value.trim();
  if (!text && !attachImgs.length) return;
  $('input').value = '';
  autoGrow();
  acBox.classList.remove('show');
  // a steer and a regular prompt draw the SAME bubble (who, this text, these
  // images, stamped now): only the command and the header's words differ
  const steer = mode === 'steer';
  const el = addMsgMd('user', steer ? T('who_user_steer') : T('who_user'), text,
                      steer ? 'who_user_steer' : 'who_user');
  el.__ts = Date.now();
  appendImgs(el, attachImgs);
  forceScroll(el);
  addKebab(el, () => ({ copy: text, time: Date.now() }));
  let cmd;
  if (steer) {
    cmd = {type: 'steer', message: text};
  } else {
    cmd = {type: 'prompt', message: text};
    if (streaming) cmd.streamingBehavior = 'followUp';
    showBusy();   // already breathing: pi is receiving the prompt
  }
  if (attachImgs.length)
    cmd.images = attachImgs.map(a => ({ type: 'image', data: a.data, mimeType: a.mimeType }));
  attachImgs = []; renderChips();
  cmd._client = CLIENT_ID;   // stripped by the server before reaching pi
  postCommand(cmd, r => { if (!r.success) { hideBusy(); flash(T('msg_rejected', { err: r.error || '' })); } });
  updateSendBtn();   // input emptied: during a run the button reverts to "Stop"
}

// side drawer (mobile)
$('menuBtn').onclick = () => sideToggle();     // no arg: keep the event out of xDance
$('closeMenu').onclick = () => closeSidebar();
$('scrim').onclick = () => { if (!dragSuppress) closeSidebar(); };
// ---- the header's sidebar button has ONE meaning and two tiers ----------------
// «a barra lateral» is what it names, whichever way it opens. On a phone it pushes the
// drawer (the swipe, the ✕ and the scrim are its siblings). On a wide window it
// collapses the panel that is normally part of the page — asked 2025-11-25: «possibilidade
// de colapsar a sidebar em desktop. Por defeito fica expandida», so the default is exactly
// what the app has always shown and the choice is remembered like every other option.
// The sidebar's TWO BIG GROUPS (Sessões / Opções), each with a header that is the toggle
// itself, open by default and remembered per group (asked 2025-11-25: «2 grandes grupos
// colapsáveis, abertos por defeito, setting em localStorage»). One rule carries the look and
// the state: both the chevron and the hiding hang off aria-expanded, so what you see and what
// an AT announces cannot drift apart.
const GROUPS = [['grpSessions', 'webpi:secSessions'], ['grpOptions', 'webpi:secOptions']];
// How fast a group's clip may sweep, and how the INVISIBLE part of its travel is paid for
// (the three rules and which slice comes first: AGENTS, "two big groups, header == the
// toggle"). Asked 2025-11-25 with the diagnosis already inside it: «ao abrir ocupa logo a
// janela toda e abranda ja «fora de vista»; ao fechar nao se nota porque se apanha ja a fase
// final; o «opcoes», mais pequeno, nunca deixa notar o desfasamento. Solucao: duracao
// variavel, genero 15px/frame maximo». Both halves of that are measured: SLIDE_EASE peaks at
// 2.50x its own average (it hands over most of the distance in the first frames — exactly
// where the reader is), and one flat duration spends the same milliseconds on the part of the
// body below the sidebar's fold, where nobody can see it. 15px/frame is the number the user
// proposed; what ships is DOUBLE that («esta a dar, mas podes colocar 2x mais rapido»), with
// the mechanism unchanged — one token, and the guard reads it from this file so the ceiling it
// tolerates moves with it.
const GROUP_MAX_PX_PER_FRAME = 60, GROUP_TAIL_SPEEDUP = 3, GROUP_ROLL_MAX_MS = 1100;
// the shortest roll worth animating. It is NOT the chat's SLIDE_MS: at 60px/frame a 426px body
// wants 118ms, and borrowing the bubble's 200ms floor made every group shorter than ~600px of
// travel land on the same 200ms as a much taller one — which both hides the cap (measured
// 38px/frame instead of 60) and destroys "a taller body rolls longer" (measured 167ms vs 166ms).
// Seven frames is still readable as movement, so the floor sits there.
const GROUP_ROLL_MIN_MS = 120;
const MS_PER_FRAME = 1000 / 60;
function groupOpen(which) { return localStorage.getItem(which) !== 'shut'; }   // open by default
// The body rolls with the chat's OWN vocabulary (SLIDE_MS / SLIDE_EASE): the app has two
// animations and they must not run at two speeds. What made this instant at first is a real
// hazard — these bodies hold the sidebar's scrollers — but the answer is not «no animation»,
// it is the three rules written next to AGENTS ("two big groups, header == the toggle"), and
// the `groups` scenario measures the first of them: a #dirList parked at 30px comes back at
// 30px. With the OS asking for reduced motion there is no roll at all — a group has no native
// <details> to fall back on, so its gate lives with the state change, not with a click.
function rollGroup(body, expand, nat) {
  // the caller owns the two gates (a roll was asked for, and there IS a height to roll);
  // this only moves the box. `.rolling` is already on it, which is what keeps a closing body
  // displayed while its height shrinks.
  // where the roll starts: mid-flight reversals take over from the height the eye is at
  const running = body.__roll && body.__roll.playState === 'running';
  const from = running ? Math.min(body.getBoundingClientRect().height, nat)
           : (expand ? 0 : nat);
  const to = expand ? nat : 0;
  // The content SLIDES while the box unrolls — the chat's own vocabulary (SLIDE_SHIFT), and the
  // reason is measured, not decorative: with only the height animated, the FIRST section of a tall
  // body lands at its resting place in one frame (its edge went 0 -> 97px in 16ms and sat there
  // for the other 200ms), because the box grows downward while its top stays put. On a collapse
  // the clip climbs through the lines the reader IS looking at, so that direction always looked
  // fine. The shift puts motion at the top of the group, at the eye, in both ways; it is a plain
  // function of the height, so it stays right at every keyframe of a two-segment roll too.
  const shiftOf = (h) => (-SLIDE_SHIFT * (1 - Math.max(0, Math.min(1, h / nat)))).toFixed(2);
  // The travel is from -> to, and the sidebar's own window is [0, win]. Budget frames per slice:
  // the slice the reader can watch goes at the cap, the slice under the fold goes faster, because
  // paying the same rate there only hides the deceleration somewhere nobody can see it.
  const win = Math.min(nat, ($('sidebar') || {}).clientHeight || nat);
  const lo = Math.min(from, to), hi = Math.max(from, to), span = (hi - lo) || 1;
  const visPx = Math.max(0, Math.min(hi, win) - Math.max(lo, 0));
  const offPx = Math.max(0, (hi - lo) - visPx);
  const fVis = visPx / GROUP_MAX_PX_PER_FRAME;
  const fOff = offPx / (GROUP_MAX_PX_PER_FRAME * GROUP_TAIL_SPEEDUP);
  const dur = Math.min(GROUP_ROLL_MAX_MS, Math.max(GROUP_ROLL_MIN_MS, Math.round((fVis + fOff) * MS_PER_FRAME)));
  // which slice the edge enters first is decided by where it STARTS, not by the direction: a
  // body whose bottom is under the fold begins its closing travel in the invisible slice, and
  // getting this backwards hands 45px/frame to the part the reader is watching (measured: 225)
  const visFirst = from <= win;
  const turn = (fVis + fOff) ? (visFirst ? fVis : fOff) / (fVis + fOff) : 0;
  const kf = [{ height: from + 'px', transform: `translateY(${shiftOf(from)}px)`, easing: 'linear' }];
  if (turn > 0.02 && turn < 0.98) {
    const mid = Math.max(lo, Math.min(hi, win));      // where the path crosses the fold
    kf.push({ offset: turn, height: mid + 'px', transform: `translateY(${shiftOf(mid)}px)`,
              easing: 'linear' });
  }
  kf.push({ height: to + 'px', transform: `translateY(${shiftOf(to)}px)` });
  const done = rollHandover(body, '__rollTok', body.__roll);
  body.style.height = from + 'px';                   // the state the eye sees on the next frame
  const a = body.animate(kf, { duration: dur });     // linear per segment: the cap is the promise
  body.__roll = a;
  const finish = () => done(() => {
    a.cancel();                                      // height back to CSS, in the SAME task as
    body.style.height = '';                          // the class coming off, so no frame shows
    body.classList.remove('rolling');                // the measured pixel (or the full height)
  });
  a.finished.then(finish, () => done(() => { body.style.height = ''; body.classList.remove('rolling'); }));
  return true;
}
// ONE painter, and the ONLY place that writes aria-expanded for a group. `animate` is true
// only for a human toggle: boot and a language swap must land in the stored state without
// rolling anything (a page that animates its own saved state on load is a page that moves by
// itself), and they must also clear a roll left mid-flight.
function applyGroups(animate) {
  for (const [id, key] of GROUPS) {
    const head = $(id + 'Head'), body = $(id + 'Body');
    if (!head || !body) continue;
    const open = groupOpen(key);
    head.title = T(open ? 'grp_hide_tt' : 'grp_show_tt', { what: head.querySelector('span').textContent });
    const was = head.getAttribute('aria-expanded') === 'true';
    if (was === open) continue;
    // The ORDER is the whole feature, and getting it wrong is silent: a CLOSING body must be
    // armed (`.rolling`) BEFORE the state flips, because the flip is what applies display:none
    // — measured after it, the body reports 0 and every collapse falls back to instant. The
    // measurement stays a single line for both directions because arming makes the closing box
    // measurable and the flip makes the opening one.
    if (!open) body.classList.add('rolling');
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    const nat = Math.max(body.scrollHeight, body.offsetHeight);
    const roll = animate && nat > 0 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!roll) {
      if (body.__roll) { body.__rollTok = Symbol(); body.__roll.cancel(); body.__roll = null; }
      body.style.height = '';
      body.classList.remove('rolling');               // the shut look is CSS, not a half-state
      continue;
    }
    // the clip belongs to the roll, in EITHER direction: an opening body is displayed by the
    // flip, but while its box is shorter than its content an unclipped body paints that
    // content over whatever lives under the group
    body.classList.add('rolling');
    rollGroup(body, open, nat);
  }
}
function groupToggle(which) {
  const key = which === 'grpSessions' ? 'webpi:secSessions' : 'webpi:secOptions';
  const open = !($(which + 'Head').getAttribute('aria-expanded') === 'true');
  localStorage.setItem(key, open ? 'open' : 'shut');
  applyGroups(true);
}
for (const [id] of GROUPS) {
  const head = $(id + 'Head');
  if (head) head.onclick = () => groupToggle(id);
}
applyGroups();

const sideWide = () => window.matchMedia('(min-width: 761px)').matches;
let sideAway = false;
try { sideAway = localStorage.getItem('webpi:side') === 'away'; } catch (e) { /* private mode: stay expanded */ }
// ONE painter for everything the state touches: the class, the button's name and its
// aria-expanded. Nothing else may write them, or a hidden sidebar and a button that
// promises to hide it become two different facts.
function applySide() {
  const wide = sideWide();
  document.body.classList.toggle('sideAway', wide && sideAway);
  const b = $('menuBtn');
  if (wide) {
    b.setAttribute('aria-expanded', sideAway ? 'false' : 'true');
    b.setAttribute('aria-label', T(sideAway ? 'side_show' : 'side_hide'));
    b.title = T(sideAway ? 'side_show' : 'side_hide');
  } else {
    // the drawer is never «collapsed», it is closed: aria-expanded belongs to a panel
    // that is part of the page, and a drawer that opens over the page is a different shape
    b.removeAttribute('aria-expanded');
    b.setAttribute('aria-label', T('side_open'));
    b.title = T('side_open');
  }
}
function sideToggle() {
  if (!sideWide()) { openSidebar(); return; }    // the phone: the drawer, nothing else
  sideAway = !sideAway;
  try { localStorage.setItem('webpi:side', sideAway ? 'away' : 'open'); } catch (e) { /* remembers nothing */ }
  // The state (class, aria-expanded, the button's verb) flips FIRST and the roll is a
  // transient decoration on top of it — the same order the sidebar groups roll on, and for
  // the same reason: the flip is what applies display:none, so a closing panel must be
  // armed BEFORE it, or it vanishes mid-flight and the collapse falls back to instant.
  applySide();
  rollSide(!sideAway);
}
// The panel rides a transform; the chat changes width ONCE (measured, and asserted by the
// harness: a continuous roll costs ~21ms per frame with 200 bubbles, because every width
// step makes syncMsgExtents re-measure every bubble — see docs/HISTORY.md).
const SIDE_ROLL_MS = 200, CHAT_SWAP_MS = 150;   // app.css animates/pulses these exact times
let sideRollTok = 0;
function endSideRoll() {
  if (!sideRollTok) return;
  sideRollTok = 0;
  // the resting look is CSS, not a half-state
  $('sidebar').classList.remove('rolling', 'lift', 'goOut', 'goIn');
}
function rollSide(wantOpen) {
  const as = $('sidebar');
  endSideRoll();                                  // a second press mid-roll lands the first
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { autoGrow(); return; }
  // The chat takes its FINAL width at the START of either roll — that is its one and only
  // relayout of the gesture (measured; a continuous follow costs ~21ms per frame). A
  // collapse takes the panel out of the row so the chat grows under it; an expand keeps the
  // panel IN the row (its slot occupied) and rides it into that slot from the left edge.
  // No rAF and no forced reflow here ON PURPOSE: the ride is an animation and carries its
  // own from-state — app.css says why (a transition needed a previous painted state and
  // snapped instead of riding in a batched run).
  chatSwap();
  if (wantOpen) as.classList.add('rolling', 'goIn');       // rides into its own slot
  else as.classList.add('rolling', 'lift', 'goOut');       // out of the row: the chat grows
  const tok = Symbol();
  sideRollTok = tok;
  setTimeout(() => {
    if (tok !== sideRollTok) return;
    sideRollTok = 0;
    as.classList.remove('rolling', 'lift', 'goOut', 'goIn');
  }, SIDE_ROLL_MS + 40);
}
function chatSwap() {
  const c = $('chat');
  c.classList.remove('chatSwap');
  void c.offsetWidth;                             // restart the dip, even back to back
  c.classList.add('chatSwap');
  setTimeout(() => c.classList.remove('chatSwap'), CHAT_SWAP_MS + 60);
  // the chat just changed width with no window resize to announce it: the sticky-plate
  // extents (msgRO) and the FAB anchor (the chat's own ResizeObserver) both notice on
  // their own, but the composer's line count has nothing observing it
  autoGrow();
}
// crossing the tier must re-decide, never guess: the stored «away» may not hide the
// phone's drawer (the CSS rule is width-gated for the same reason), and the button's
// name and aria state follow the tier that is now real
try {
  const mqSide = window.matchMedia('(min-width: 761px)');
  const reSide = () => { endSideRoll(); applySide(); };   // a tier crossing mid-roll must not
  if (mqSide.addEventListener) mqSide.addEventListener('change', reSide);
  else if (mqSide.addListener) mqSide.addListener(reSide);
} catch (e) { /* no matchMedia: applySide() already ran once at boot */ }
applySide();
function openSidebar(xDance = true) {
  hideKMenus();
  if (xDance) {
    // the X is display:none while the drawer is closed: a box that has just
    // appeared has no previous state to transition FROM, so tap-open shows
    // it at home (ghost, off-screen) for one frame, then flips the classes
    const cm = $('closeMenu');
    cm.classList.add('ghost');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      $('sidebar').classList.add('open');
      $('scrim').classList.add('show');
      cm.classList.remove('ghost');
    }));
    return;
  }
  $('sidebar').classList.add('open');
  $('scrim').classList.add('show');
}
function closeSidebar(animate = true) {
  $('sidebar').classList.remove('open');
  $('scrim').classList.remove('show');
  const cm = $('closeMenu');
  if (animate) {   // the X slides out with the panel (class + transform, no keyframes)
    cm.classList.add('ghost');   // keeps it displayed while it rides to home
    setTimeout(() => {
      if (!$('sidebar').classList.contains('open')) cm.classList.remove('ghost');
    }, 220);
  }
}

// ---- the drawer's two drag gestures are ONE mechanism (mobile) ----
// One finger pushes the panel (with the ✕ glued to it), which snaps at the
// 30%-of-width threshold, and every inline style is dropped when it lands.
// The two swipes are mirrors of each other and differ only in:
//   dir     +1 = a right drag on #chat (drawer closed) opens it;
//           -1 = a left drag (from anywhere, drawer open) closes it;
//   ghost   the opener must light the ✕ up (it is display:none until the
//           panel is .open) and step the ⋯ menus aside while dragging;
//   extras  the closer suppresses the click that lands right after a real
//           drag, so the tap trailing the finger is not taken as activating
//           what sits under the panel.
const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
const sbEl = $('sidebar');

// ═════════ SELECTION: a turn is the whole world (the phone, 2026-11-27) ═════ //
// «Um dedo do sítio errado e de repente selecciona a página quase toda.» Two halves,
// two owners: CSS decides WHAT can join a selection (app.css: only `.md`, `pre` and the
// tool boxes are text, the chrome is not), this decides HOW FAR it reaches: the TURN —
// from the user bubble that opened it to the next one. NOT one bubble: one pi message
// is spread over a text bubble, a reasoning bubble and a dozen tool cards, so a wall
// per bubble would cut an answer in half. The same notion the re-anchor dedupe walks
// (TURN_CAP above), for the same reason.
// The pair rule (AGENTS): write the selection ONLY when it is not already inside its
// turn. Writing it unconditionally fights the browser's own drag, and a handler that
// writes what its own event reports can re-fire forever.
const SEL_EDGE_SLOP = 24;            // px: a press this close to an end holds a handle
let selWriting = false;              // our own write must not re-enter the clamp
let turnMemo = { first: null, last: null };
// true when sibling `a` comes before sibling `b` in the chat (both are #chat children)
const sibBefore = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
function inTurn(el, t) {
  return el === t.first || el === t.last || (sibBefore(t.first, el) && sibBefore(el, t.last));
}
// the #chat child that owns this node (a bubble, a compaction divider, a notice)
function chatChildOf(node) {
  let el = node && (node.nodeType === 1 ? node : node.parentElement);
  if (!el || !chat.contains(el)) return null;
  while (el.parentElement && el.parentElement !== chat) el = el.parentElement;
  return el.parentElement === chat ? el : null;
}
const turnOpens = (el) => !!(el && el.classList && el.classList.contains('user'));
function turnOf(bubble) {
  const m = turnMemo;
  // the memo is valid while both edges are still in the page and still straddle this
  // bubble: a drag fires selectionchange at every step and must not walk the chat each time
  if (m.first && m.last && m.first.isConnected && m.last.isConnected && inTurn(bubble, m)) return m;
  const kids = [...chat.children];
  const i = kids.indexOf(bubble);
  if (i < 0) return null;
  let a = i, b = i;
  while (a > 0 && !turnOpens(kids[a - 1])) a--;
  while (b + 1 < kids.length && !turnOpens(kids[b + 1])) b++;
  turnMemo = { first: kids[a], last: kids[b] };
  return turnMemo;
}
function clampSelToTurn() {
  if (selWriting) return;
  const s = document.getSelection();
  if (!s || !s.rangeCount || s.isCollapsed) return;
  const ae = document.activeElement, tag = ae && ae.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || (ae && ae.isContentEditable)) return;
  const ab = chatChildOf(s.anchorNode);
  if (!ab) return;                    // did not begin in the chat: not ours to own
  const t = turnOf(ab);
  if (!t) return;
  const fb = chatChildOf(s.focusNode);
  if (fb && inTurn(fb, t)) return;    // already inside: never write, never fight
  selWriting = true;
  try {
    // the anchor stays exactly where the reader put it; only the far end is stopped.
    // setBaseAndExtent keeps anchor/focus roles (isBackwards follows the geometry), so
    // the handle the reader is holding is still the one they are holding.
    const edge = (!fb || sibBefore(t.last, fb)) ? t.last : t.first;
    const off = (edge === t.last) ? edge.childNodes.length : 0;
    s.setBaseAndExtent(s.anchorNode, s.anchorOffset, edge, off);
  } catch (err) { /* a browser that refuses the write: the selection stays as it is */ }
  selWriting = false;
}
document.addEventListener('selectionchange', clampSelToTurn);

// The reader is holding a selection handle: that finger belongs to the SELECTION — not
// to the drawer, and not to a box's sideways scroll. The twin of scrollerWants() below,
// same shape on purpose: the decision is made once per finger, at the finger's START
// point (where it grabbed), and it hands the finger over instead of stealing it back.
function selectionHolds(x, y) {
  const s = document.getSelection();
  if (!s || !s.rangeCount || s.isCollapsed || !chat.contains(s.anchorNode)) return false;
  const rects = s.getRangeAt(0).getClientRects();
  if (!rects.length) return false;    // a selection with no box (hidden, collapsed body)
  const near = (r) => x >= r.left - SEL_EDGE_SLOP && x <= r.right + SEL_EDGE_SLOP &&
                      y >= r.top - SEL_EDGE_SLOP && y <= r.bottom + SEL_EDGE_SLOP;
  return near(rects[0]) || near(rects[rects.length - 1]);
}

// The doors that END a selection: a panel gesture that took the finger, and any redraw
// (its bubbles may be the ones the selection points into, and a range into a detached
// node is how a «ghost» selection behaves weirdly). NOT a plain page scroll: select,
// scroll, then copy is a real flow on a phone, and with the turn cap in force a
// selection that survives a scroll is still bounded by one turn.
function dropChatSelection() {
  const s = document.getSelection();
  if (!s || !s.rangeCount) return;
  if (!chat.contains(s.anchorNode) && !chat.contains(s.focusNode)) return;   // composer, path row
  s.removeAllRanges();
}

// A double-tap inside a box of code or output selects ONE LINE. Native double-tap
// selects a whitespace-delimited run, which inside a log line is a useless fragment,
// and one line is exactly what gets copied out of pi's output. Prose is left to the
// native word selection deliberately: it is good, and this door would only fight it.
// (Two taps also means two `click`s: safe here because a click only toggles a bubble
// when it lands on a `summary`, and these boxes live in the body.)
const DBL_TAP_MS = 340, DBL_TAP_MOVE = 24;
let lastTap = { t: 0, x: 0, y: 0 };
function caretAt(x, y) {
  if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
  const cp = document.caretPositionFromPoint && document.caretPositionFromPoint(x, y);
  return cp ? { startContainer: cp.offsetNode, startOffset: cp.offset } : null;
}
// char offset inside box.textContent -> (text node, offset): a diff's text is spread
// over spans, so the offset has to be mapped back before anything can select it
function pointAtOffset(root, target) {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n, seen = 0;
  while ((n = w.nextNode())) {
    const len = (n.nodeValue || '').length;
    if (seen + len >= target) return { node: n, off: target - seen };
    seen += len;
  }
  return null;
}
function selectLineAt(box, x, y) {
  const cr = caretAt(x, y);
  if (!cr || !cr.startContainer || !box.contains(cr.startContainer)) return;
  const probe = document.createRange();
  probe.selectNodeContents(box);
  probe.setEnd(cr.startContainer, cr.startOffset);
  const at = probe.toString().length;            // the caret as a char offset in the box
  const txt = box.textContent;
  const a = txt.lastIndexOf('\n', at - 1) + 1;
  let b = txt.indexOf('\n', at);
  if (b < 0) b = txt.length;
  while (b > a && txt[b - 1] === '\r') b--;
  if (b - a < 1) return;                          // an empty line: nothing to select
  const pa = pointAtOffset(box, a), pb = pointAtOffset(box, b);
  if (!pa || !pb) return;
  const r = document.createRange();
  r.setStart(pa.node, pa.off); r.setEnd(pb.node, pb.off);
  const s = document.getSelection();
  s.removeAllRanges(); s.addRange(r);             // inside one box: the turn clamp leaves it
}
chat.addEventListener('pointerup', (e) => {
  if (e.pointerType !== 'touch') return;          // a mouse keeps the native behaviour
  const now = Date.now();
  const again = now - lastTap.t < DBL_TAP_MS &&
    Math.abs(e.clientX - lastTap.x) <= DBL_TAP_MOVE && Math.abs(e.clientY - lastTap.y) <= DBL_TAP_MOVE;
  lastTap = { t: now, x: e.clientX, y: e.clientY };
  if (!again) return;
  const box = e.target.closest && e.target.closest('.tres, .targs, .tdiff, .prebox > pre');
  if (box) selectLineAt(box, e.clientX, e.clientY);
}, { passive: true });

// A sideways drag that starts inside a box which can scroll THAT way belongs to the
// box, never to the drawer: sliding a table (or a code block) across a phone was
// opening the sidebar instead (reported 2026-11-26, the day the table scrollers
// arrived). The box wins only when it has somewhere to go in the direction of the
// finger — the same rule the browser uses for scroll chaining — so at the END of a
// table a sideways drag is the swipe again and the drawer opens. The walk stops at
// the nearest such box: it is the thing under the reader's finger.
function scrollerWants(node, root, dx) {
  for (let el = node; el && el !== root; el = el.parentElement) {
    const ox = getComputedStyle(el).overflowX;
    if (ox !== 'auto' && ox !== 'scroll') continue;
    const room = el.scrollWidth - el.clientWidth;
    if (room < 2) continue;
    // the content follows the finger: a right drag reveals what is on the LEFT
    return dx > 0 ? el.scrollLeft > 0 : el.scrollLeft < room - 1;
  }
  return false;
}

function bindPanelDrag({ target, dir, ghost, gate, onArm, onRelease }) {
  let st = null;                        // { x0, y0, dx, dragging, owned } of the live finger
  target.addEventListener('touchstart', e => {
    if (!isMobile() || e.touches.length !== 1 || !gate()) return;
    const t = e.touches[0];
    st = { x0: t.clientX, y0: t.clientY, dx: 0, dragging: false, owned: false };
  }, { passive: true });
  target.addEventListener('touchmove', e => {
    if (!st) return;
    const t = e.touches[0];
    st.dx = t.clientX - st.x0;
    const dy = Math.abs(t.clientY - st.y0);
    const push = dir * st.dx;           // how far the finger pushes the panel
    if (!st.dragging) {
      if (st.owned) return;             // this finger was handed to a scroller already
      // only clear horizontal drags; vertical scrolling wins
      if (push < 16 || push < dy * 1.3) return;
      // …and a horizontal drag inside a box with room to scroll wins for that box:
      // no `preventDefault()`, so the browser scrolls it and the panel never moves.
      // Decided ONCE per finger, or a box that runs out of room mid-drag would hand
      // the same gesture to the drawer half-way through.
      if (selectionHolds(st.x0, st.y0)) { st.owned = true; return; }   // a handle owns the finger
      if (scrollerWants(e.target, target, st.dx)) { st.owned = true; return; }
      st.dragging = true;
      if (onArm) onArm();
      sbEl.style.transition = $('closeMenu').style.transition = 'none';
      $('scrim').style.transition = 'none';  // the darkness tracks the finger, it must never lag
    }
    e.preventDefault();
    const w = sbEl.offsetWidth;
    // ONE quantity carries the whole gesture: openPx = how many px of the
    // panel are already on screen (0 = its home off-stage, w = fully open).
    // The push is clamped at both ends (a mid-drag reversal past home must
    // not drag the panel the wrong way). Everything else just READS off
    // openPx: the panel sits at translateX(openPx - w) — its CSS home is
    // translateX(-w) — and the scrim's darkness is simply openPx / w.
    const travel = Math.min(Math.max(push, 0), w);
    const openPx = dir > 0 ? travel : w - travel;
    const shift = 'translateX(' + (openPx - w) + 'px)';
    sbEl.style.transform = shift;
    const cm = $('closeMenu');          // the ✕ stays glued to the panel while sliding
    if (ghost) cm.classList.add('ghost');
    cm.style.transform = shift;
    // the scrim darkens AS the pull starts, it does not wait for the lock
    const sc = $('scrim');
    sc.classList.add('show');
    sc.style.opacity = String(openPx / w);
  }, { passive: false });
  const end = () => {
    if (!st) return;
    if (st.dragging) {
      const w = sbEl.offsetWidth, cm = $('closeMenu'), sc = $('scrim');
      const landed = dir * st.dx > w * 0.3;   // pushed past 30% of the width
      const finalOpen = dir > 0 ? landed : !landed;   // does the snap land open?
      // panel and X snap together from the release point, the ghost kept
      // alive until landing (then classes flip with matching values, no
      // jumps; the ghost also covers the opener, where the ✕ was hidden)
      const shift = finalOpen ? 'translateX(0)' : 'translateX(' + (-w) + 'px)';
      sbEl.style.transition = cm.style.transition = 'transform .2s ease';
      sbEl.style.transform = cm.style.transform = shift;
      onRelease(Math.abs(st.dx), w, landed);
      // the scrim rode the finger, so it must FINISH the slide too: a
      // closing closeSidebar(false) switches it off at the release itself,
      // which would blink the half-dark screen off mid-slide. It is held
      // through the snap (dragSuppress already gates the click that lands
      // on it) and only switched off when the snap lands.
      sc.classList.add('show');
      sc.style.transition = 'opacity .2s ease';
      sc.style.opacity = finalOpen ? '1' : '0';
      setTimeout(() => {
        cm.classList.remove('ghost');
        sbEl.style.transition = sbEl.style.transform = '';
        cm.style.transition = cm.style.transform = '';
        if (!finalOpen) sc.classList.remove('show');
        sc.style.transition = sc.style.opacity = '';
      }, 220);
    }
    st = null;
  };
  target.addEventListener('touchend', end);
  target.addEventListener('touchcancel', end);
}

// swipe right on the chat opens the drawer
bindPanelDrag({
  target: chat, dir: 1, ghost: true,
  gate: () => !sbEl.classList.contains('open'),
  onArm: () => { hideKMenus(); dropChatSelection(); },  // the ⋯ menu steps aside now, not at the gesture's end
  onRelease: (dragPx, w, landed) => { if (landed) openSidebar(false); },  // the swipe already glued the ✕ itself
});

// with the drawer open, dragging LEFT closes it (from anywhere)
let dragSuppress = false;
bindPanelDrag({
  target: document, dir: -1, ghost: false,
  gate: () => sbEl.classList.contains('open'),
  onArm: () => dropChatSelection(),     // the panel gesture is not about the text
  onRelease: (dragPx, w, landed) => {
    if (dragPx > 24) { dragSuppress = true; setTimeout(() => dragSuppress = false, 400); }
    if (landed) closeSidebar(false);   // classes flip with the matching transform value, no jump
  },
});

// ---------------------------------------------------------------- startup
autoGrow();                                  // size input+button before the first paint settles
window.addEventListener('resize', autoGrow); // rotation / toolbar collapse: vars change
applyI18nStatic();

// language picker in the sidebar: endonyms (not translated names) plus the
// emoji flag. Deliberate: on Android/macOS a flag shows, on Windows the pair of
// regional indicators degrades to the country letters ("PT") — readable, just
// not a picture. A flag that is a picture everywhere would have to be a
// vendored SVG outside the native <select>, which cannot hold an image.
const LANGS = [['en', '🇬🇧 English'], ['pt', '🇵🇹 Português']];
(function initLangSel() {
  const sel = $('langSel');
  for (const [c, name] of LANGS) {
    const o = document.createElement('option');
    o.value = c; o.textContent = name;
    sel.appendChild(o);
  }
  sel.value = LANG;
  sel.onchange = () => {
    LANG = sel.value;
    localStorage.setItem('webpi:lang', LANG);
    applyI18nStatic();
    applySide();            // the sidebar button's NAME is state-dependent, so a swap re-bakes it
    applyGroups();          // same reason: each group's tooltip names what it shows or hides
    updateStatus(...LAST_ST);   // rewrites status/dynamic labels in the new language
    renderSessions();           // session rows bake their tooltips: redraw them from the cache
    renderFavs(); updateFavBtn();   // favourite rows bake the ✕'s name and the star's too
    // …and so does the current-folder line (its tooltip and accessible name carry the verb
    // «(Toque para alterar)») and every folder row's star carries the verb «Estrelar» /
    // «Tirar dos favoritos». The PATH itself is never re-worded: it is not chrome we draw.
    paintPath(); paintRowStars();
    labelFrontier();            // the top marker bakes its label too
    updateAttachUI();           // the chip tooltips and the 📎 title bake theirs
    updateSendBtn();            // so does the icon button's tooltip (words live only there now)
    // the push banner's language is stored per endpoint by the server, so a
    // switch must re-post it: this is a user gesture and the only door that runs
    // with the new language in hand while a subscription exists
    if (!$('pushRow').hidden && $('pushChk').checked) pushSync();
    // the «Resultado:» rule is chrome, not words pi wrote — it follows the language
    for (const e of document.querySelectorAll('.msg.tool')) {
      if (e.__lbl) cardLabel(e, e.__lbl.kind, e.__lbl.timeoutSec);   // «Comando (timeout em 5m):»
      if (e.__fields) refields(e);   // «• Ficheiro:» — the words follow, the values are pi's
      if (e.__draftRaw) redrawEditDraft(e);   // a draft still being typed re-labels too
      if (e.__draftFields) redrawFieldsDraft(e);   // and so does a read's half-typed rows
    }
    if (LAST_STATS) paintStats(LAST_STATS);   // «tokens: …» / «contexto: …%» re-say themselves
    relabelChat();          // every label we drew in the chat (who / raciocínio /
                            // stat words / compaction) follows the language now
    // the bulk menu bakes its words when it is BUILT, so an open one must be rebuilt
    // (it is not inside #chat, so relabelChat() cannot reach it)
    if ($('bulkMenu').classList.contains('show')) buildBulkMenu();
  };
})();
connectEvents();
browse(loadState().dir || null); // last remembered folder; otherwise the top-level folder
