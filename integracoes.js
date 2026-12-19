/* BARBER WORLD — área de Integrações
   Cadastro de lojas, fornecedores parceiros e importação de catálogo por CSV.
   O token do marketplace nunca passa por aqui: a conexão real acontece no servidor. */
(function () {
  "use strict";

  var SUPABASE_URL = "https://qxjwwfgiwecvzlayrbdu.supabase.co";
  // Mesma chave pública que o index.html declara no próprio script; nada de segredo aqui.
  var SUPABASE_ANON = (function () {
    if (window.SUPABASE_ANON_KEY) return window.SUPABASE_ANON_KEY;
    var m = document.querySelector('meta[name="supabase-anon"]');
    if (m && m.content) return m.content;
    return "sb_publishable_8oKCjHe11FvWH1SF0xwMLw_gijLsNOX";
  })();

  var CANAIS = {
    mercadolivre: "Mercado Livre",
    shopee: "Shopee",
    magalu: "Magalu",
    amazon: "Amazon",
    tiktok: "TikTok Shop"
  };
  var ENTREGA = {
    retirada: "Retirada no fornecedor",
    fornecedor_despacha: "Fornecedor despacha",
    revendedor_envia: "Revendedor recebe e envia"
  };

  var db = null;
  var sessao = null;
  var organizacaoId = null;
  var fornecedores = [];
  var lojas = [];

  var el = function (id) { return document.getElementById(id); };

  function feedback(id, mensagem, erro) {
    var p = el(id);
    if (!p) return;
    p.textContent = mensagem || "";
    p.className = "int-feedback " + (mensagem ? (erro ? "erro" : "ok") : "");
  }

  function escapar(t) {
    return String(t == null ? "" : t)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function limpar(v) { return String(v == null ? "" : v).trim(); }

  /* ---------------------------------------------------------------- acesso */

  function carregarSdk() {
    return new Promise(function (resolve) {
      if (window.supabase && window.supabase.createClient) return resolve(true);
      var s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
      s.onload = function () { resolve(Boolean(window.supabase)); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
  }

  function mostrarAcesso(pedido) {
    el("intAcesso").classList.toggle("hidden", !pedido);
    el("intPainel").classList.toggle("hidden", Boolean(pedido));
    el("intSairBtn").classList.toggle("hidden", !pedido && !sessao);
  }

  function entrar(email, senha) {
    return db.auth.signInWithPassword({ email: email, password: senha });
  }

  function sair() {
    return db.auth.signOut().then(function () {
      sessao = null; organizacaoId = null; fornecedores = []; lojas = [];
      el("intFormLogin").reset();
      feedback("intLoginFeedback", "Sessão encerrada.");
      mostrarAcesso(false);
    });
  }

  function garantirOrganizacao() {
    // O vínculo define em que organização o usuário age. Nunca vem de user_metadata.
    return db.from("rev_membros").select("organizacao_id, papel").limit(1).maybeSingle()
      .then(function (r) {
        if (r.error) throw r.error;
        if (r.data && r.data.organizacao_id) { organizacaoId = r.data.organizacao_id; return organizacaoId; }
        return null;
      });
  }

  /* ---------------------------------------------------------------- lojas */

  function pintarLojas() {
    var ul = el("intListaLojas");
    if (!lojas.length) { ul.innerHTML = '<li class="int-vazio">Nenhuma loja cadastrada.</li>'; return; }
    ul.innerHTML = lojas.map(function (l) {
      var estado = l.estado === "conectada" ? "Conectada"
        : l.estado === "reconectar" ? "Reconectar" : "Aguardando autorização";
      var rotulo = CANAIS[l.canal] || l.canal;
      return '<li><span><strong>' + escapar(rotulo) + '</strong>' +
        (l.apelido ? ' · ' + escapar(l.apelido) : '') + '</span><span>' + escapar(estado) + '</span></li>';
    }).join("");
  }

  function carregarLojas() {
    if (!organizacaoId) return Promise.resolve();
    return db.from("rev_contas_canal")
      .select("id, canal, apelido, estado, loja_externa_id")
      .eq("organizacao_id", organizacaoId)
      .order("canal")
      .then(function (r) {
        if (r.error) throw r.error;
        lojas = r.data || [];
        pintarLojas();
      });
  }

  function salvarLoja(ev) {
    ev.preventDefault();
    var canal = limpar(el("intLojaCanal").value);
    var apelido = limpar(el("intLojaApelido").value);
    var lojaExternaId = limpar(el("intLojaId").value);
    var estado = limpar(el("intLojaEstado").value) || "pendente";
    if (!canal) { feedback("intLojaFeedback", "Escolha o canal.", true); return; }
    if (!organizacaoId) { feedback("intLojaFeedback", "Conta sem organização vinculada.", true); return; }
    if (estado === "conectada" && !lojaExternaId) {
      feedback("intLojaFeedback", "Para marcar como conectada, informe o identificador da loja autorizada.", true);
      return;
    }
    feedback("intLojaFeedback", "Salvando...");
    db.from("rev_contas_canal").insert({
      organizacao_id: organizacaoId,
      canal: canal,
      apelido: apelido || null,
      // Enquanto a autorização não existe, guardamos um marcador distinto por cadastro.
      loja_externa_id: lojaExternaId || ("pendente:" + Date.now()),
      estado: estado
    }).then(function (r) {
      if (r.error) {
        var msg = String(r.error.message || "");
        if (msg.indexOf("duplicate") >= 0 || msg.indexOf("unique") >= 0) {
          feedback("intLojaFeedback", "Esta loja já está ligada a uma conta.", true);
        } else {
          feedback("intLojaFeedback", "Não foi possível salvar: " + msg, true);
        }
        return;
      }
      el("intFormLoja").reset();
      feedback("intLojaFeedback", "Loja salva.");
      carregarLojas();
    });
  }

  /* ---------------------------------------------------------- fornecedores */

  function pintarFornecedores() {
    var ul = el("intListaFornecedores");
    var sel = el("intCsvFornecedor");
    if (!fornecedores.length) {
      ul.innerHTML = '<li class="int-vazio">Nenhum fornecedor cadastrado.</li>';
      sel.innerHTML = '<option value="">Cadastre um fornecedor primeiro</option>';
      return;
    }
    ul.innerHTML = fornecedores.map(function (f) {
      return '<li><span><strong>' + escapar(f.nome) + '</strong></span><span>' +
        escapar(ENTREGA[f.modo_entrega] || f.modo_entrega || "—") + '</span></li>';
    }).join("");
    sel.innerHTML = fornecedores.map(function (f) {
      return '<option value="' + escapar(f.id) + '">' + escapar(f.nome) + '</option>';
    }).join("");
  }

  function carregarFornecedores() {
    if (!organizacaoId) return Promise.resolve();
    return db.from("rev_fornecedores")
      .select("id, nome, modo_entrega, prazo_despacho_dias, cidade, canais_permitidos")
      .eq("organizacao_id", organizacaoId)
      .order("nome")
      .then(function (r) {
        if (r.error) throw r.error;
        fornecedores = r.data || [];
        pintarFornecedores();
      });
  }

  function salvarFornecedor(ev) {
    ev.preventDefault();
    var nome = limpar(el("intFornNome").value);
    var entrega = limpar(el("intFornEntrega").value);
    var prazo = limpar(el("intFornPrazo").value);
    var cidade = limpar(el("intFornCidade").value);
    var canais = limpar(el("intFornCanais").value);
    if (!nome) { feedback("intFornFeedback", "Informe o nome do fornecedor.", true); return; }
    if (!entrega) { feedback("intFornFeedback", "Escolha o modo de entrega.", true); return; }
    if (!organizacaoId) { feedback("intFornFeedback", "Conta sem organização vinculada.", true); return; }

    feedback("intFornFeedback", "Salvando...");
    db.from("rev_fornecedores").insert({
      organizacao_id: organizacaoId,
      nome: nome,
      modo_entrega: entrega,
      prazo_despacho_dias: prazo ? Number(prazo) : null,
      cidade: cidade || null,
      canais_permitidos: canais
        ? canais.split(",").map(function (c) { return c.trim().toLowerCase(); }).filter(Boolean)
        : []
    }).then(function (r) {
      if (r.error) { feedback("intFornFeedback", "Não foi possível salvar: " + r.error.message, true); return; }
      el("intFormFornecedor").reset();
      feedback("intFornFeedback", "Fornecedor salvo.");
      carregarFornecedores();
    });
  }

  /* -------------------------------------------------------------- catálogo */

  var CABECALHO = ["sku", "titulo", "cor", "tamanho", "custo_centavos", "estoque", "galpao", "atualizado_em"];

  function lerCsv(texto) {
    var linhas = texto.replace(/\r\n/g, "\n").split("\n").filter(function (l) { return l.trim() !== ""; });
    if (!linhas.length) return { ok: false, erro: "Arquivo vazio." };
    var sep = linhas[0].indexOf(";") >= 0 ? ";" : ",";
    var cab = linhas[0].split(sep).map(function (c) { return c.trim().toLowerCase(); });
    var faltando = CABECALHO.filter(function (c) { return cab.indexOf(c) < 0; });
    if (faltando.length) return { ok: false, erro: "Colunas ausentes: " + faltando.join(", ") + "." };

    var idx = {};
    CABECALHO.forEach(function (c) { idx[c] = cab.indexOf(c); });
    var validas = [], invalidas = [], vistos = {};

    for (var i = 1; i < linhas.length; i++) {
      var cels = linhas[i].split(sep).map(function (c) { return c.trim(); });
      var linha = {};
      CABECALHO.forEach(function (c) { linha[c] = cels[idx[c]] || ""; });
      var problema = null;
      if (!linha.sku) problema = "SKU vazio";
      else if (!linha.titulo) problema = "Título vazio";
      else if (!/^\d+$/.test(linha.custo_centavos)) problema = "Custo deve ser em centavos inteiros";
      else if (!/^\d+$/.test(linha.estoque)) problema = "Estoque deve ser número inteiro";
      else if (vistos[linha.sku]) problema = "SKU repetido no arquivo";
      if (problema) invalidas.push({ linha: i + 1, sku: linha.sku, motivo: problema });
      else { vistos[linha.sku] = true; validas.push(linha); }
    }
    return { ok: true, validas: validas, invalidas: invalidas, total: linhas.length - 1 };
  }

  function pintarPrevia(r) {
    var box = el("intCsvResultado");
    var html = '<p><strong>' + r.total + '</strong> linha(s): <strong>' + r.validas.length +
      '</strong> válida(s), <strong>' + r.invalidas.length + '</strong> com problema.</p>';
    if (r.validas.length) {
      html += '<table class="int-tabela"><tr><th>SKU</th><th>Produto</th><th>Custo</th><th>Estoque</th></tr>';
      r.validas.slice(0, 20).forEach(function (l) {
        html += '<tr><td>' + escapar(l.sku) + '</td><td>' + escapar(l.titulo) + '</td><td>' +
          escapar(l.custo_centavos) + '</td><td>' + escapar(l.estoque) + '</td></tr>';
      });
      html += '</table>';
      if (r.validas.length > 20) html += '<p class="int-nota">Mostrando as 20 primeiras linhas.</p>';
    }
    if (r.invalidas.length) {
      html += '<table class="int-tabela"><tr><th>Linha</th><th>SKU</th><th>Motivo</th></tr>';
      r.invalidas.forEach(function (l) {
        html += '<tr><td>' + l.linha + '</td><td>' + escapar(l.sku) + '</td><td>' + escapar(l.motivo) + '</td></tr>';
      });
      html += '</table>';
    }
    box.innerHTML = html;
  }

  function previaCsv() {
    var arq = el("intCsvArquivo").files && el("intCsvArquivo").files[0];
    if (!arq) { el("intCsvResultado").innerHTML = '<p>Escolha um arquivo CSV.</p>'; return; }
    var leitor = new FileReader();
    leitor.onload = function () {
      var r = lerCsv(String(leitor.result || ""));
      if (!r.ok) { el("intCsvResultado").innerHTML = '<p>' + escapar(r.erro) + '</p>'; return; }
      pintarPrevia(r);
    };
    leitor.readAsText(arq, "utf-8");
  }

  /* ------------------------------------------------------------------- abas */

  function trocarAba(nome) {
    ["lojas", "fornecedores", "catalogo"].forEach(function (n) {
      el("intAba" + n.charAt(0).toUpperCase() + n.slice(1)).classList.toggle("hidden", n !== nome);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".int-aba"), function (b) {
      b.classList.toggle("active", b.dataset.aba === nome);
    });
  }

  /* ------------------------------------------------------------------ setup */

  function aoEntrar(user) {
    sessao = user || null;
    mostrarAcesso(true);
    return garantirOrganizacao().then(function () {
      return Promise.all([carregarLojas(), carregarFornecedores()]);
    }).catch(function (e) {
      feedback("intLoginFeedback", "Entrou, mas não foi possível ler seus dados: " + (e && e.message ? e.message : e), true);
    });
  }

  function iniciar() {
    var botao = el("abrirIntegracoesBtn");
    if (botao) {
      botao.addEventListener("click", function () {
        el("integracoesDialog").showModal();
      });
    }
    el("intSairBtn").addEventListener("click", function () {
      if (sessao && db) sair(); else mostrarAcesso(false);
    });
    el("intFormLogin").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var email = limpar(el("intEmail").value);
      var senha = el("intSenha").value;
      feedback("intLoginFeedback", "Entrando...");
      entrar(email, senha).then(function (r) {
        if (r.error) throw r.error;
        feedback("intLoginFeedback", "Conectado.");
        return aoEntrar(r.data && r.data.user);
      }).catch(function (e) {
        feedback("intLoginFeedback", "Não foi possível entrar: " + (e && e.message ? e.message : e), true);
      });
    });
    el("intFormLoja").addEventListener("submit", salvarLoja);
    el("intFormFornecedor").addEventListener("submit", salvarFornecedor);
    el("intCsvPreviaBtn").addEventListener("click", previaCsv);
    Array.prototype.forEach.call(document.querySelectorAll(".int-aba"), function (b) {
      b.addEventListener("click", function () { trocarAba(b.dataset.aba); });
    });
    trocarAba("lojas");
    mostrarAcesso(false);

    carregarSdk().then(function (ok) {
      if (!ok) { feedback("intLoginFeedback", "Sem conexão com a internet.", true); return; }
      db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON);
      return db.auth.getSession().then(function (r) {
        var s = r.data && r.data.session;
        if (s && s.user) return aoEntrar(s.user);
      });
    }).catch(function (e) {
      feedback("intLoginFeedback", "Falha ao iniciar: " + (e && e.message ? e.message : e), true);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", iniciar);
  else iniciar();
})();
