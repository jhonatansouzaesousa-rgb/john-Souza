/* BARBER WORLD 6.8 — importação de catálogo e publicação em lote
   Uma tela: o fornecedor escolhe a planilha (e o ZIP das fotos, se tiver),
   confere o que entrou e publica. Os produtos válidos entram pausados e são publicados após a confirmação,
   se cumprirem os requisitos da vitrine.

   Carregue no index.html, antes de </body>:
     <script src="./bw-importar.js"></script>

   Ajusta o botão "+ Adicionar produtos" do painel do fornecedor, escrevendo
   o HTML direto no DOM.
*/
(function () {
  "use strict";
  if (window.BWImportar) return;

  var BUCKET = "bw55-fotos";
  var LOTE_MAX = 500;
  var TAM_MAX = 3145728; // 3 MB, o limite do bucket

  var COLUNAS = ["SKU", "EAN_GTIN", "Nome_Produto", "Categoria", "Subcategoria", "Marca",
    "Custo_Atacado_BRL", "Preco_Sugerido_Venda_BRL", "Estoque_Disponivel", "Peso_g",
    "Altura_cm", "Largura_cm", "Comprimento_cm", "NCM", "Prazo_Despacho_Dias",
    "Garantia_Meses", "Origem", "Especificacao_Principal", "Ficha_Tecnica",
    "Descricao_Completa", "Arquivo_Foto", "Capa_Fundo_Branco", "Canais_Permitidos", "Status"];

  var FICHA = ["sku", "categoria", "marca", "modelo", "gtin", "cor", "tamanho", "material",
    "conteudo", "garantia", "atributos", "registro", "peso", "altura", "largura",
    "comprimento", "fotos", "condicao", "sugerido"];

  var el = function (id) { return document.getElementById(id); };
  var db = null;
  var textoAtual = "";
  var fotos = [];
  var conf = null;
  var ocupado = false;
  var leitura = 0, revisao = 0, lendoPlanilha = false, lendoFotos = false;
  var fotosRepetidas = 0, urlsEnviadas = Object.create(null);
  var catalogoAtual = null;

  function esc(t) {
    return String(t == null ? "" : t).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ---- CSV ---------------------------------------------------------------

  function linhas(texto) {
    var out = [], c = "", aspas = false;
    for (var i = 0; i < texto.length; i++) {
      var ch = texto[i];
      if (ch === '"') { aspas = !aspas; c += ch; }
      else if (ch === "\n" && !aspas) { out.push(c); c = ""; }
      else if (ch !== "\r") c += ch;
    }
    if (aspas) throw Error("Há aspas abertas na planilha. Confira o arquivo.");
    if (c.trim()) out.push(c);
    return out;
  }

  function celulas(linha, separador) {
    var out = [], c = "", aspas = false;
    for (var i = 0; i < linha.length; i++) {
      var ch = linha[i];
      if (aspas) {
        if (ch === '"') { if (linha[i + 1] === '"') { c += '"'; i++; } else aspas = false; }
        else c += ch;
      } else if (ch === '"') aspas = true;
      else if (ch === separador) { out.push(c); c = ""; }
      else c += ch;
    }
    out.push(c);
    return out;
  }

  // ---- Apoio -------------------------------------------------------------

  function chave(nome) {
    return String(nome || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/\s+/g, " ").trim();
  }

  function centavos(v) {
    var s = String(v || "").trim().replace(/\s/g, "");
    if (!s) return null;
    if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
    var n = Number(s);
    return isFinite(n) ? Math.round(n * 100) : null;
  }

  function gtinOk(c) {
    var s = 0;
    for (var i = 0; i < c.length; i++) s += Number(c[i]) * ((c.length - i) % 2 === 0 ? 3 : 1);
    return s % 10 === 0;
  }

  function desmontarFicha(t) {
    var out = {};
    String(t || "").split("|").forEach(function (p) {
      var i = p.indexOf(":");
      if (i < 0) return;
      var k = p.slice(0, i).trim().toLowerCase(), v = p.slice(i + 1).trim();
      if (!v) return;
      if (k === "spec") k = "atributos";
      if (FICHA.indexOf(k) >= 0) out[k] = v.slice(0, 1000);
    });
    return out;
  }

  function numero(v) { return /^[0-9]{1,7}([.,][0-9]{1,3})?$/.test(String(v || "").trim()); }

  var proibido = /(https?:\/\/|www\.|wa\.me\/|whats\s?app|[\w.+-]+@[\w.-]+\.[a-z]{2,}|<[/!a-z])/i;

  // ---- Conferência -------------------------------------------------------

  // O CSV é preservado. A capa local é identificada pelo conteúdo, inclusive
  // quando o ZIP contém duas fotos diferentes com o mesmo nome.
  var escolhas = new Map(), pagina = 0, miniaturas = new Map();
  var linhaGaleria = 0, paginaGaleria = 0, opcoesGaleria = [];
  function baseFoto(s) {
    return String(s || "").split(/[\\/]/).pop().replace(/\.(jpe?g|png|webp)$/i, "");
  }
  function termoFoto(s) {
    return chave(s).replace(/[\s_.-]+/g, " ").trim();
  }
  function indiceFotos(itens) {
    var exato = new Map(), bases = new Map(), donos = new Map(), porHash = new Map();
    function incluir(indice, k, f) {
      if (!k) return;
      if (!indice.has(k)) indice.set(k, new Map());
      indice.get(k).set(f.hash, f);
    }
    fotos.forEach(function (f) {
      incluir(exato, chave(f.name), f);
      incluir(bases, termoFoto(baseFoto(f.name)), f);
      porHash.set(f.hash, f);
    });
    function sinais(item) {
      var gtin = valor(item, "EAN_GTIN");
      return [[termoFoto(valor(item, "SKU")), "SKU"],
        [/^(?:\d{8}|\d{12,14})$/.test(gtin) && gtinOk(gtin) ? gtin : "", "código de barras"],
        [termoFoto(valor(item, "Nome_Produto")), "nome do produto"]];
    }
    function reservar(k, linha) {
      if (!k) return;
      if (!donos.has(k)) donos.set(k, linha);
      else if (donos.get(k) !== linha) donos.set(k, 0);
    }
    itens.forEach(function (item) {
      sinais(item).forEach(function (par) {
        if (!par[0]) return;
        ["", " capa", " principal"].forEach(function (s) { reservar(par[0] + s, item.linha); });
      });
      var arq = valor(item, "Arquivo_Foto");
      if (arq && !/^https?:/i.test(arq)) reservar(termoFoto(baseFoto(arq)), item.linha);
    });
    function resolver(item) {
      var original = valor(item, "Arquivo_Foto"), escolha = porHash.get(escolhas.get(item.linha));
      if (escolha) return { foto: escolha, via: "Escolhida por você" };
      if (/^https:\/\/[^/\s@]+\/[^\s]+$/.test(original)) return { link: original, via: "Link do catálogo" };
      var direto = exato.get(chave(original));
      if (direto && direto.size === 1) return { foto: direto.values().next().value, via: "Nome do arquivo" };
      var possibilidades = new Map(), conflito = false;
      function buscar(k, motivo) {
        if (!k || !bases.has(k)) return;
        if (donos.get(k) !== item.linha) { conflito = true; return; }
        bases.get(k).forEach(function (f) {
          if (!possibilidades.has(f.hash)) possibilidades.set(f.hash, { foto: f, via: motivo, auto: true });
        });
      }
      if (original && !/^https?:/i.test(original)) buscar(termoFoto(baseFoto(original)), "Nome do arquivo");
      sinais(item).forEach(function (par) {
        if (!par[0]) return;
        ["", " capa", " principal"].forEach(function (s) { buscar(par[0] + s, par[1]); });
      });
      if (!conflito && possibilidades.size === 1) return possibilidades.values().next().value;
      return { pendente: true, sugeridas: Array.from(possibilidades.keys()),
        aviso: !fotos.length ? "Envie a foto ou um ZIP." :
          conflito || possibilidades.size > 1 ? "Há mais de uma correspondência. Escolha a capa." :
          "Escolha a capa entre as fotos enviadas." };
    }
    var resultados = itens.map(resolver), usadas = new Map();
    // Um mesmo conteúdo pode ser usado por vários produtos se o fornecedor
    // o indicar explicitamente. Não deduzir esse compartilhamento.
    resultados.forEach(function (r) {
      if (r.foto) usadas.set(r.foto.hash, (usadas.get(r.foto.hash) || 0) + 1);
    });
    return resultados.map(function (r) {
      if (r.auto && usadas.get(r.foto.hash) > 1) return { pendente: true, sugeridas: [r.foto.hash], aviso: "Foto associada a outro produto. Confirme a capa." };
      return r;
    });
  }

  function conferirLinha(v, vistos, capa, linha) {
    var m = [];
    var sku = v("SKU"), nome = v("Nome_Produto"), marca = v("Marca"), cat = v("Categoria");
    var skuNormalizado = sku.trim().toUpperCase();
    var desc = v("Descricao_Completa"), gtin = v("EAN_GTIN");

    if (!sku) m.push("SKU em branco.");
    else if (vistos[skuNormalizado]) m.push("SKU repetido — já apareceu na linha " + vistos[skuNormalizado] + ".");
    else vistos[skuNormalizado] = linha;

    if (!marca) m.push("Marca em branco.");
    if (!cat) m.push("Categoria em branco.");
    if (nome.length < 2 || nome.length > 110) m.push("Título precisa de 2 a 110 caracteres.");
    if (!desc) m.push("Descrição em branco.");
    else if (desc.length > 1800) m.push("Descrição com mais de 1.800 caracteres.");
    if (!/^\d+(?:[.,]\d{1,2})?$/.test(v("Custo_Atacado_BRL")) || !(centavos(v("Custo_Atacado_BRL")) > 0 && centavos(v("Custo_Atacado_BRL")) <= 2147483647)) m.push("Informe um custo válido.");
    if (v("Preco_Sugerido_Venda_BRL") && (!/^\d+(?:[.,]\d{1,2})?$/.test(v("Preco_Sugerido_Venda_BRL")) || centavos(v("Preco_Sugerido_Venda_BRL")) <= 0 || centavos(v("Preco_Sugerido_Venda_BRL")) > 2147483647)) m.push("Preço sugerido inválido.");
    if (!/^\d{1,6}$/.test(v("Estoque_Disponivel"))) m.push("Informe estoque de 0 a 999999.");

    if (gtin) {
      if (!/^\d+$/.test(gtin)) m.push("GTIN precisa ser só números.");
      else if ([8, 12, 13, 14].indexOf(gtin.length) < 0) m.push("GTIN com " + gtin.length + " dígitos.");
      else if (/^0+$/.test(gtin)) m.push("GTIN só com zeros.");
      else if (!gtinOk(gtin)) m.push("GTIN com dígito verificador errado.");
    }

    [["Peso_g", "peso"], ["Altura_cm", "altura"], ["Largura_cm", "largura"], ["Comprimento_cm", "comprimento"]]
      .forEach(function (p) {
        var val = v(p[0]);
        if (!numero(val)) m.push("Informe " + p[1] + " da embalagem em número.");
        else if (Number(val.replace(",", ".")) <= 0) m.push(p[1] + " precisa ser maior que zero.");
      });

    if (capa.pendente) m.push(capa.aviso);

    if (proibido.test(nome)) m.push("Título com link, e-mail, telefone ou HTML.");
    if (proibido.test(desc)) m.push("Descrição com link, e-mail, telefone ou HTML.");
    if (["SKU", "Marca", "Categoria", "Subcategoria", "Especificacao_Principal", "Ficha_Tecnica"].some(function(key) { return proibido.test(v(key)); })) m.push("Retire links, contatos e HTML da ficha técnica.");
    return m;
  }

  // Campos da tela e equivalências comuns em arquivos de fornecedores.
  var campos = [
    ["Nome_Produto","Nome do produto *","produto|nome|titulo|name|title|item|descricao curta|nome do produto"],
    ["SKU","Código / SKU *","codigo|cod|codigo sku|codigo do produto|referencia|ref|code|id"],
    ["Custo_Atacado_BRL","Preço de atacado (R$) *","custo atacado|preco de atacado|preco atacado|custo|preco|preco r|price|valor|valor unitario|preco unitario"],
    ["Estoque_Disponivel","Estoque","estoque|stock|quantidade|qtd|qtde|saldo"],
    ["Categoria","Categoria","category|grupo|linha|familia"],
    ["Descricao_Completa","Descrição","descricao|description|detalhes|obs"],
    ["Arquivo_Foto","Imagem (URL ou arquivo)","imagem|foto|image|img|url imagem|imagem url|url|capa|foto principal"],
    ["Marca","Marca","brand|fabricante"],
    ["Preco_Sugerido_Venda_BRL","Venda sugerida (R$)","preco sugerido|sugerido|preco venda|preco de venda|pvp"],
    ["EAN_GTIN","Código de barras","ean|gtin|codigo de barras"],
    ["Peso_g","Peso (g)","peso|peso em g"],
    ["Altura_cm","Altura (cm)","altura"],
    ["Largura_cm","Largura (cm)","largura"],
    ["Comprimento_cm","Comprimento (cm)","comprimento|profundidade cm"]
  ];
  var fonte = null, mapa = {}, padroes = {}, demonstracao = false, somenteEstoque = true, substituir = false;
  var vitrine = [], paginaVitrine = 0, versaoVitrine = 0;
  function moeda(n) { return (n / 100).toLocaleString("pt-BR",{style:"currency",currency:"BRL"}); }
  function normalizarPreco(v) {
    var s = String(v ?? "").trim().replace(/^R\$\s*/i,"");
    if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(s)) s = s.replace(/\./g,"");
    return s.replace(/^(\d+),(\d{1,2})$/, "$1.$2");
  }
  function nomeColuna(v) { return chave(v).replace(/[^a-z0-9]+/g," ").trim(); }
  function separarDados(texto,nome) {
    var cab, linhasDados;
    texto = texto.replace(/^\uFEFF/,"").trimStart();
    if (/\.json$/i.test(nome)) {
      var obj;
      try { obj=JSON.parse(texto); } catch (_) { throw Error("JSON inválido. Confira as aspas e a estrutura da lista."); }
      var arr = Array.isArray(obj) ? obj : obj?.produtos || obj?.items || obj?.products;
      if (!Array.isArray(arr) || !arr.length || arr.some(x => !x || typeof x !== "object" || Array.isArray(x))) throw Error("Use uma lista JSON com um objeto por produto.");
      cab = Array.from(new Set(arr.flatMap(x=>Object.keys(x))));
      if (cab.length>200 || arr.length*cab.length>2000000) throw Error("Divida esse arquivo em listas menores.");
      linhasDados = arr.map(x=>cab.map(k=>Object.hasOwn(x,k) && x[k]!=null ? String(x[k]) : ""));
    } else {
      var ls=linhas(texto.replace(/\r\n?/g,"\n")).filter(x=>x.trim());
      if (!ls.length) throw Error("Escolha um arquivo com produtos.");
      var sep=[";",",","\t","|"].sort((a,b)=>celulas(ls[0],b).length-celulas(ls[0],a).length)[0];
      cab=celulas(ls.shift(),sep);
      linhasDados=ls.map(l=>celulas(l,sep)).filter(r=>r.some(v=>v.trim()));
    }
    cab=cab.map(k=>k.trim());
    if(!cab.length || !linhasDados.length) throw Error("O arquivo precisa de cabeçalho e pelo menos um produto.");
    if(cab.length>200 || linhasDados.length*cab.length>2000000) throw Error("Divida esse arquivo em listas menores.");
    if(cab.some(k=>!k) || new Set(cab.map(chave)).size!==cab.length) throw Error("Confira as colunas sem nome ou repetidas no cabeçalho.");
    return {cab,linhas:linhasDados};
  }
  function mapear(tabela) {
    var nomes=tabela.cab.map(nomeColuna), resultado={}, usados=new Set();
    COLUNAS.forEach(k=>{
      var campo=campos.find(c=>c[0]===k);
      var aliases=[nomeColuna(k),...(campo ? campo[2].split("|") : [])];
      var opcoes=aliases.map(a=>nomes.indexOf(a)).filter(i=>i>=0 && !usados.has(i));
      var i=opcoes.find(i=>tabela.linhas.some(r=>String(r[i]??"").trim())) ?? opcoes[0] ?? -1;
      resultado[k]=i;
      if(i>=0) usados.add(i);
    });
    return resultado;
  }
  var complementos=["Marca","Categoria","Descricao_Completa","Estoque_Disponivel","Peso_g","Altura_cm","Largura_cm","Comprimento_cm"];
  function montarCampos() {
    function controle(c) {
      var k=c[0];
      return '<label>'+esc(c[1])+'<select data-campo="'+k+'"><option value="-1">Sem coluna</option>'+
        fonte.cab.map((h,i)=>'<option value="'+i+'"'+(mapa[k]===i?' selected':'')+'>'+esc(h)+'</option>').join("")+'</select></label>';
    }
    el("bwMapa").innerHTML=campos.slice(0,9).map(controle).join("");
    el("bwMapaExtra").innerHTML=campos.slice(9).map(controle).join("");
    el("bwPadroes").innerHTML=complementos.map(k=>'<label>'+esc(campos.find(c=>c[0]===k)[1])+
      '<input type="text" data-padrao="'+k+'" placeholder="Se estiver em branco" value="'+esc(padroes[k]||"")+'"></label>').join("");
    el("bwExtras").open=false;
    el("bwEtapa2").hidden=false;
  }
  function montarItens(tabela,indices) {
    return tabela.linhas.map(function (r,i) {
      var c=COLUNAS.map(k=>{
        var v=String(r[indices[k]]??"").trim() || padroes[k] || "";
        return k==="Custo_Atacado_BRL" || k==="Preco_Sugerido_Venda_BRL" ? normalizarPreco(v) : v;
      });
      return {cab:COLUNAS,c,linha:i+2, desalinhado:r.length!==tabela.cab.length};
    });
  }
  function ler(texto, existentes) {
    var tabela,indices;
    try {
      tabela=fonte && texto===textoAtual ? fonte : separarDados(texto,"dados.csv");
      indices=tabela===fonte ? mapa : mapear(tabela);
    } catch(e) { return {erro:e.message}; }
    var faltam=campos.slice(0,3).filter(c=>indices[c[0]]<0).map(c=>c[1].replace(/ \*$/,""));
    if(faltam.length) return {erro:"Faltam colunas. Selecione em Confira as colunas — "+faltam.join(", ")+ "."};
    var escolhidas=campos.map(c=>indices[c[0]]).filter(i=>i>=0);
    if(new Set(escolhidas).size!==escolhidas.length) return {erro:"Uma coluna foi usada duas vezes. Selecione uma coluna diferente ou escolha Sem coluna."};
    var itens=montarItens(tabela,indices), capas=indiceFotos(itens), vistos=Object.create(null);
    var prontas=[], recusadas=[], ignoradas=[], naLista=new Set();
    itens.forEach(function(item,i){
      var v=k=>valor(item,k), sku=v("SKU").toUpperCase(), repetido=!!sku && !!vistos[sku];
      var antigo=existentes?.get?.(sku);
      if(sku) naLista.add(sku);
      item.capa=capas[i];
      var motivos=[], duplicado=repetido;
      if(antigo?.id && antigo.versao!=null && !repetido) {
        item.anterior=antigo;
        item.capa={link:antigo.foto,via:"Capa atual"};
        vistos[sku]=item.linha;
        if(!v("Estoque_Disponivel")) item.c[COLUNAS.indexOf("Estoque_Disponivel")]=String(antigo.estoque);
        if(!/^\d{1,6}$/.test(v("Estoque_Disponivel"))) motivos.push("Estoque inválido.");
        if(!/^\d+(?:\.\d{1,2})?$/.test(v("Custo_Atacado_BRL")) || !(centavos(v("Custo_Atacado_BRL"))>0 && centavos(v("Custo_Atacado_BRL"))<=2147483647)) motivos.push("Preço inválido.");
        if(chave(antigo.titulo)!==chave(v("Nome_Produto"))) motivos.push("Esse SKU pertence a outro nome. Confira em Meus produtos.");
        if(antigo.ficha?.sugerido && Number(antigo.ficha.sugerido)<centavos(v("Custo_Atacado_BRL"))) motivos.push("Custo acima da venda sugerida. Confira em Meus produtos.");
      } else {
        motivos=conferirLinha(v,vistos,item.capa,item.linha);
        if(existentes?.has(sku)) { duplicado=true; motivos.unshift("SKU já cadastrado. Confira o cadastro."); }
        if(sku.length>120 || v("Marca").length>120 || v("Categoria").length>120) motivos.push("SKU, marca e categoria devem ter até 120 caracteres.");
        if(v("Preco_Sugerido_Venda_BRL") && centavos(v("Preco_Sugerido_Venda_BRL"))<centavos(v("Custo_Atacado_BRL"))) motivos.push("Venda sugerida abaixo do preço de atacado.");
      }
      if(item.desalinhado) motivos.unshift("Quantidade de colunas diferente do cabeçalho.");
      var semEstoque=somenteEstoque && /^0+$/.test(v("Estoque_Disponivel"));
      var inalterado=antigo?.id && item.anterior && Number(antigo.custo)===centavos(v("Custo_Atacado_BRL")) && Number(antigo.estoque)===Number(v("Estoque_Disponivel"));
      if(motivos.length) recusadas.push({...item,sku:v("SKU"),nome:v("Nome_Produto"),motivos,duplicado});
      else if(semEstoque || inalterado) ignoradas.push({...item,motivo:semEstoque?"Sem estoque · ignorado":"Sem alterações"});
      else prontas.push(item);
    });
    var pausar=substituir ? (catalogoAtual?.produtos||[]).filter(p=>p.ativo && p.id && p.ficha?.sku && !naLista.has(p.ficha.sku.trim().toUpperCase())) : [];
    return {identificados:itens.length,prontas,recusadas,ignoradas,pausar};
  }
  function valor(item, k) {
    var n = item.cab.indexOf(k);
    return n >= 0 ? String(item.c[n] == null ? "" : item.c[n]).trim() : "";
  }

  function produtoDe(item, urls) {
    var v = function (k) { return valor(item, k); };
    var f = desmontarFicha(v("Ficha_Tecnica"));
    f.sku = v("SKU"); f.marca = v("Marca"); f.categoria = v("Categoria"); f.condicao = "novo";
    if (v("EAN_GTIN")) f.gtin = v("EAN_GTIN");
    if (v("Peso_g")) f.peso = v("Peso_g").replace(",", ".");
    if (v("Altura_cm")) f.altura = v("Altura_cm").replace(",", ".");
    if (v("Largura_cm")) f.largura = v("Largura_cm").replace(",", ".");
    if (v("Comprimento_cm")) f.comprimento = v("Comprimento_cm").replace(",", ".");
    if (v("Subcategoria")) f.modelo = v("Subcategoria").slice(0, 1000);
    if (v("Especificacao_Principal")) f.atributos = v("Especificacao_Principal").slice(0, 1000);
    var sug = centavos(v("Preco_Sugerido_Venda_BRL"));
    if (sug) f.sugerido = String(sug);
    Object.keys(f).forEach(function (k) { if (FICHA.indexOf(k) < 0) delete f[k]; });

    var capa = item.capa;
    return {
      titulo: v("Nome_Produto").slice(0, 110),
      descricao: v("Descricao_Completa").slice(0, 1800),
      foto: capa.link || (capa.foto && urls[capa.foto.hash]) || "",
      custo: centavos(v("Custo_Atacado_BRL")) || 0,
      estoque: parseInt(v("Estoque_Disponivel"), 10) || 0,
      ativo: false,
      ficha: f
    };
  }

  // ---- ZIP e fotos -------------------------------------------------------

  function entradasZIP(buf) {
    var v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (var i = buf.length - 22; i >= 0; i--) {
      if (v.getUint32(i, true) === 0x06054b50) {
        var n = v.getUint16(i + 10, true), pos = v.getUint32(i + 16, true), out = [];
        for (var k = 0; k < n; k++) {
          if (v.getUint32(pos, true) !== 0x02014b50) break;
          var metodo = v.getUint16(pos + 10, true), comp = v.getUint32(pos + 20, true), tamanho = v.getUint32(pos + 24, true);
          var nn = v.getUint16(pos + 28, true), en = v.getUint16(pos + 30, true), cn = v.getUint16(pos + 32, true);
          var local = v.getUint32(pos + 42, true);
          var nome = new TextDecoder("utf-8").decode(buf.subarray(pos + 46, pos + 46 + nn));
          var inicio = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
          out.push({ nome: nome, metodo: metodo, tamanho: tamanho, dados: buf.subarray(inicio, inicio + comp) });
          pos += 46 + nn + en + cn;
        }
        return out;
      }
    }
    return null;
  }

  async function abrirZIP(file, progresso) {
    if (typeof DecompressionStream !== "function") throw new Error("Este navegador não abre ZIP. Escolha as fotos soltas.");
    if (file.size > 150 * 1024 * 1024) throw new Error("ZIP acima de 150 MB. Divida em pacotes menores.");
    var buf = new Uint8Array(await file.arrayBuffer());
    var lista = entradasZIP(buf);
    if (!lista) throw new Error("Não foi possível ler este ZIP.");
    if (lista.length > 10000) throw new Error("O ZIP tem mais de 10 mil arquivos. Divida em pacotes menores.");
    var totalBytes = 0;
    var out = [];
    for (var i = 0; i < lista.length; i++) {
      var e = lista[i];
      if (/\/$/.test(e.nome) || !/\.(jpe?g|png|webp)$/i.test(e.nome)) continue;
      if (e.tamanho > 20 * 1024 * 1024) continue;
      try {
        var dados;
        if (e.metodo === 0) dados = e.dados;
        else if (e.metodo === 8) dados = new Uint8Array(await new Response(new Blob([e.dados]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
        else continue;
        totalBytes += dados.byteLength;
        if (totalBytes > 300 * 1024 * 1024) throw new Error("ZIP descompactado acima de 300 MB.");
        var nome = e.nome.split("/").pop();
        var tipo = /\.png$/i.test(nome) ? "image/png" : /\.webp$/i.test(nome) ? "image/webp" : "image/jpeg";
        out.push(new File([dados], nome, { type: tipo }));
        if (progresso && out.length % 25 === 0) progresso(out.length);
      } catch (e) { if (/300 MB/.test(e.message)) throw e; }
    }
    if (!out.length) throw new Error("Nenhuma imagem JPG, PNG ou WEBP válida foi encontrada no ZIP.");
    return out;
  }

  function comprimir(file) {
    return new Promise(function (ok, falha) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth, h = img.naturalHeight, cv = document.createElement("canvas");
        var t = [[2000, .9], [1600, .78], [1200, .65], [800, .55]];
        for (var i = 0; i < t.length; i++) {
          var e = Math.min(1, t[i][0] / Math.max(w, h));
          cv.width = Math.max(1, Math.round(w * e)); cv.height = Math.max(1, Math.round(h * e));
          var cx = cv.getContext("2d");
          cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height);
          cx.drawImage(img, 0, 0, cv.width, cv.height);
          var d = cv.toDataURL("image/jpeg", t[i][1]);
          var bytes = Math.round((d.length - 23) * 0.75);
          if (bytes <= TAM_MAX) { cv.width = cv.height = 0; return ok(d); }
        }
        cv.width = cv.height = 0;
        falha(new Error("A imagem passou de 3 MB mesmo reduzida."));
      };
      img.onerror = function () { URL.revokeObjectURL(url); falha(new Error("Não foi possível ler a imagem.")); };
      img.src = url;
    });
  }

  function blobDe(dataUrl) {
    var b = atob(dataUrl.split(",")[1]), u = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return new Blob([u], { type: "image/jpeg" });
  }

  async function hashFoto(blob) {
    if (!window.crypto || !window.crypto.subtle) throw new Error("Use o aplicativo ou uma conexão HTTPS para conferir fotos.");
    var digest = await window.crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest)).map(function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
  }

  function nome32() {
    var b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    return Array.from(b).map(function (x) { return ("0" + x.toString(16)).slice(-2); }).join("") + ".jpg";
  }

  function cliente() {
    if (db) return db;
    var contexto = window.BWImportarContext;
    if (contexto && typeof contexto.cliente === "function") {
      var autenticado = contexto.cliente();
      if (autenticado) return autenticado;
    }
    return window.db || null;
  }

  // ---- Biblioteca local de arquivos -------------------------------------
  // Guarda os arquivos escolhidos neste navegador para reutilização posterior.
  // Os arquivos continuam no dispositivo do fornecedor; nada é enviado ao servidor
  // até ele confirmar uma importação.
  var bibliotecaPromise = null;
  var gravacoesLocais = new Set(), repeticoes = new Map();
  function guardarLocal(file, tipo) {
    var tarefa = guardarBiblioteca(file, tipo);
    gravacoesLocais.add(tarefa);
    tarefa.finally(function () { gravacoesLocais.delete(tarefa); });
  }
  function abrirBibliotecaDB() {
    if (!window.indexedDB) return Promise.reject(new Error("Biblioteca local indisponível neste navegador."));
    if (bibliotecaPromise) return bibliotecaPromise;
    bibliotecaPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open("bw-importacoes-biblioteca", 1);
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains("arquivos")) d.createObjectStore("arquivos", { keyPath: "id" });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { bibliotecaPromise = null; reject(req.error || new Error("Não foi possível abrir a biblioteca.")); };
    });
    return bibliotecaPromise;
  }
  async function donoBiblioteca() {
    var cli = cliente();
    if (!cli || !cli.auth) return null;
    var r = await cli.auth.getSession();
    return r.data && r.data.session && r.data.session.user && r.data.session.user.id || null;
  }
  async function guardarBiblioteca(file, tipo) {
    if (!file || !window.indexedDB) return;
    try {
      var d = await abrirBibliotecaDB();
      var dono = await donoBiblioteca();
      if (!dono) return;
      var id = [dono, tipo, file.name, await hashFoto(file)].join("|");
      await new Promise(function (resolve, reject) {
        var tx = d.transaction("arquivos", "readwrite");
        tx.objectStore("arquivos").put({ id: id, dono: dono, nome: file.name, tamanho: file.size,
          tipo: file.type || "", categoria: tipo, blob: file, salvoEm: Date.now() });
        tx.oncomplete = resolve; tx.onerror = tx.onabort = function () { reject(tx.error); };
      });
    } catch (_) { /* A importação não deve falhar se o navegador bloquear armazenamento local. */ }
  }
  async function listarBiblioteca() {
    var dono = await donoBiblioteca();
    if (!dono) throw new Error("Entre na sua conta para abrir a biblioteca.");
    var d = await abrirBibliotecaDB();
    return new Promise(function (resolve, reject) {
      var tx = d.transaction("arquivos", "readonly"), req = tx.objectStore("arquivos").getAll();
      req.onsuccess = function () { resolve((req.result || []).filter(function (x) { return x.dono === dono; }).sort(function (a,b) { return b.salvoEm-a.salvoEm; })); };
      req.onerror = function () { reject(req.error); };
    });
  }
  // A exclusão é restrita a uma cópia local pertencente ao fornecedor ativo.
  async function excluirDaBiblioteca(arquivo) {
    var dono = await donoBiblioteca();
    if (!dono || arquivo.dono !== dono || !arquivo.id.startsWith(dono + "|")) {
      throw new Error("A conta mudou. Abra a biblioteca novamente.");
    }
    var d = await abrirBibliotecaDB();
    return new Promise(function (resolve, reject) {
      var tx = d.transaction("arquivos", "readwrite"), store = tx.objectStore("arquivos");
      var req = store.get(arquivo.id), removido = false;
      req.onsuccess = function () {
        var atual = req.result;
        if (atual && atual.dono === dono && atual.id === arquivo.id && atual.salvoEm === arquivo.salvoEm) {
          store.delete(arquivo.id);
          removido = true;
        }
      };
      tx.oncomplete = function () {
        if (removido) resolve();
        else reject(new Error("O arquivo mudou. Reabra a biblioteca para atualizar a lista."));
      };
      tx.onabort = function () { reject(new Error("Não foi possível excluir. Tente novamente.")); };
    });
  }

  var geracaoBiblioteca = 0;
  async function usarBiblioteca() {
    if (ocupado || lendoPlanilha || lendoFotos) return;
    var dlg = garantirDialogoBiblioteca(), vez = ++geracaoBiblioteca, excluindo = false;
    dlg.innerHTML = '<header><h2>Minha biblioteca</h2><button type="button" id="bwLibFechar" aria-label="Fechar">✕</button></header>' +
      '<p class="bwImpSub">Arquivos salvos neste dispositivo. Escolha um catálogo e quantas fotos quiser.</p>' +
      '<input id="bwLibBusca" type="search" placeholder="Pesquisar arquivos salvos" aria-label="Pesquisar arquivos salvos" style="box-sizing:border-box;width:100%;margin:10px 0;padding:12px;border-radius:10px;border:1px solid #52585b;background:transparent;color:inherit;font:inherit">' +
      '<p id="bwLibStatus" class="bwImpNota" role="status">Carregando arquivos…</p>' +
      '<div id="bwLibLista" class="bwLibLista"></div>' +
      '<button type="button" id="bwLibUsar" class="bwImpImportar" disabled>Usar arquivos selecionados</button>';
    var lista = el("bwLibLista"), aviso = el("bwLibStatus"), usar = el("bwLibUsar"), busca = el("bwLibBusca");
    function fecharLista() {
      if (excluindo) return;
      ++geracaoBiblioteca;
      if (dlg.close) dlg.close(); else dlg.removeAttribute("open");
      lista.innerHTML = "";
      lista.onclick = lista.onchange = usar.onclick = busca.oninput = null;
    }
    el("bwLibFechar").onclick = fecharLista;
    dlg.oncancel = function (e) { e.preventDefault(); fecharLista(); };
    if (dlg.showModal) { if (!dlg.open) dlg.showModal(); } else dlg.setAttribute("open", "");
    try {
      await Promise.all(Array.from(gravacoesLocais));
      var itens = await listarBiblioteca();
      if (vez !== geracaoBiblioteca) return;
      function atualizarLista() {
        var termo = chave(busca.value), total = 0, visiveis = 0;
        lista.querySelectorAll(".bwLibLinha").forEach(function (linha) {
          total++;
          linha.hidden = !linha.dataset.search.includes(termo);
          if (!linha.hidden) visiveis++;
        });
        var n = lista.querySelectorAll("input:checked").length;
        usar.disabled = excluindo || !n;
        usar.textContent = n ? "Usar selecionados (" + n + ")" : "Usar arquivos selecionados";
        aviso.textContent = !total ? "Sua biblioteca está vazia." : !visiveis ? "Nenhum arquivo encontrado." :
          total === 1 ? "1 arquivo salvo neste dispositivo." : total + " arquivos salvos neste dispositivo.";
      }
      lista.innerHTML = itens.map(function (x, i) {
        var tipo = x.categoria === "planilha" ? "Catálogo CSV" : /\.zip$/i.test(x.nome) ? "Pacote ZIP" : "Foto";
        var tamanho = x.tamanho < 1048576 ? Math.max(1, Math.round(x.tamanho/1024)) + " KB" : (x.tamanho/1048576).toFixed(1).replace(".", ",") + " MB";
        var data = new Date(x.salvoEm).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
        return '<div class="bwLibLinha" data-search="' + esc(chave(x.nome)) + '">' +
          '<label class="bwLibItem"><input type="checkbox" value="' + i + '"><span><b>' + esc(x.nome) + '</b><small>' + tipo + ' · ' + tamanho + ' · ' + esc(data) + '</small></span></label>' +
          '<button type="button" class="bwLibApagar" data-excluir="' + i + '" aria-label="Excluir da biblioteca ' + esc(x.nome) + '">Excluir</button></div>';
      }).join("");
      busca.oninput = atualizarLista;
      lista.onchange = atualizarLista;
      atualizarLista();
      lista.onclick = async function (e) {
        var b = e.target.closest("button[data-excluir]");
        if (!b || excluindo) return;
        var i = Number(b.dataset.excluir), arquivo = itens[i];
        if (!arquivo || !window.confirm('Excluir “' + arquivo.nome + '” da biblioteca deste dispositivo?\n\nA seleção atual, o arquivo original e os produtos da vitrine serão mantidos.')) return;
        excluindo = true; usar.disabled = true; el("bwLibFechar").disabled = true;
        b.disabled = true; b.textContent = "Excluindo…";
        var erro = "";
        try {
          await excluirDaBiblioteca(arquivo);
          b.closest(".bwLibLinha").remove();
          itens[i] = null;
        } catch (err) {
          b.disabled = false; b.textContent = "Excluir";
          erro = err.message || "Não foi possível excluir o arquivo.";
        } finally {
          excluindo = false; el("bwLibFechar").disabled = false;
          atualizarLista();
          aviso.textContent = erro || "Arquivo excluído da biblioteca. " + aviso.textContent;
        }
      };
      usar.onclick = async function () {
        if (excluindo || usar.disabled) return;
        var escolhidos = Array.from(lista.querySelectorAll("input:checked")).map(function (x) { return itens[Number(x.value)]; }).filter(Boolean);
        if (!escolhidos.length) return;
        var planilhas = escolhidos.filter(function (x) { return x.categoria === "planilha"; });
        var imagens = escolhidos.filter(function (x) { return x.categoria !== "planilha"; });
        if (planilhas.length > 1) { aviso.textContent = "Selecione apenas um catálogo por vez."; return; }
        fecharLista();
        if (!el("bwImpDlg").open) abrirImportador();
        var sessao = leitura;
        try {
          if (planilhas.length) {
            var arquivo = planilhas[0];
            var tarefa = escolherPlanilha(new File([arquivo.blob], arquivo.nome, {type:arquivo.tipo || "text/csv"}), true);
            sessao = leitura;
            await tarefa;
          }
          if (imagens.length && leitura === sessao && el("bwImpDlg").open) {
            await receberFotos(imagens.map(function (x) { return new File([x.blob],x.nome,{type:x.tipo}); }), true);
          }
        } catch (err) { status(err.message || "Não foi possível usar os arquivos."); }
      };
    } catch (err) { if (vez === geracaoBiblioteca) aviso.textContent = err.message || "Não foi possível carregar a biblioteca."; }
  }
  function garantirDialogoBiblioteca() {
    var d = el("bwLibDlg");
    if (!d) { d = document.createElement("dialog"); d.id = "bwLibDlg"; document.body.appendChild(d); }
    d.className = "bwImpDialog bwLibDialog";
    return d;
  }

  // ---- Ações -------------------------------------------------------------

  function status(t) { var s = el("bwImpStatus"); if (s) s.textContent = t; }

  function controles() {
    var d = el("bwImpDlg");
    if (!d) return;
    var bloqueado = ocupado || lendoPlanilha || lendoFotos;
    ["bwImpEscolherArquivo", "bwImpEscolherZip", "bwImpEscolherBiblioteca", "bwImpLimparFotos", "bwImpNovo", "bwImpPlanilha", "bwImpFotos"].forEach(function (id) {
      if (el(id)) el(id).disabled = bloqueado;
    });
    if (el("bwImpFechar")) el("bwImpFechar").disabled = bloqueado;
    el("bwImpLimparTudo").disabled = bloqueado || !(arquivoSelecionado || fotos.length || el("bwImpAvisosFotos").textContent);
    el("bwImpAcaoCatalogo").textContent = arquivoSelecionado ? "Trocar catálogo" : "Escolher arquivo";
    el("bwImpAcaoFotos").textContent = fotos.length ? "Adicionar fotos" : "Enviar fotos";
    d.querySelectorAll("[data-remover], [data-selecao]").forEach(function (b) { b.disabled = bloqueado; });
    d.querySelectorAll("[data-capa], [data-foto], [data-pag], [data-gal], #bwImpVoltarFotos, #bwImpBuscaFoto, #bwImpDesfazer").forEach(function (b) {
      b.disabled = bloqueado || !conf;
    });
    estadoArquivo();
    d.querySelectorAll("[data-campo],[data-padrao],#bwSoEstoque,#bwSubstituir,#bwExemplo,#bwTabVitrine").forEach(b=>b.disabled=bloqueado || (demonstracao && b.id==="bwSubstituir"));
    el("bwImpExecutar").disabled = bloqueado || bloqueio(conf);
  }

  function limparPrevia() {
    liberarMiniaturas();
    conf = null;
    mostrarSelecao();
    el("bwImpResultado").hidden = true;
    el("bwImpFinal").hidden = true;
    el("bwImpExecutar").hidden = false;
    el("bwImpExecutar").textContent = "Exportar para o catálogo";
    el("bwImpNovo").hidden = true;
    el("bwImpRecusadas").innerHTML = "";
    el("bwImpFinal").innerHTML = "";
    ["bwImpIdentificados", "bwImpTotalExportar", "bwImpErros", "bwImpProntos"].forEach(function (id) { el(id).textContent = "—"; });
    controles();
  }

  var arquivoSelecionado = false;
  async function escolherPlanilha(file, daBiblioteca, exemplo) {
    if (!file || ocupado || lendoPlanilha || lendoFotos) return;
    if (!/\.(csv|txt|json)$/i.test(file.name) || file.size>20*1024*1024) { el("bwAjuda").textContent="Escolha um CSV, TXT ou JSON de até 20 MB."; return; }
    opcoesIniciais(); demonstracao=!!exemplo;
    var id = ++leitura; ++revisao;
    escolhas.clear(); pagina = 0;
    arquivoSelecionado = true; lendoPlanilha = true; textoAtual = ""; catalogoAtual = null;
    limparPrevia();
    try {
      el("bwImpNome").textContent = file.name;
      el("bwAjuda").textContent="Lendo catálogo…";
      var texto=new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      if(id!==leitura)return;
      fonte=separarDados(texto,file.name);
      mapa=mapear(fonte);
      montarCampos();
      textoAtual=texto;
      el("bwAjuda").textContent="";
      if(!daBiblioteca && !demonstracao) guardarLocal(file,"planilha");
    } catch(e) {
      textoAtual="";
      el("bwAjuda").textContent=e instanceof TypeError ? "Salve em UTF-8 e tente novamente." : e.message;
    }
    finally {
      lendoPlanilha = false;
      controles();
    }
    if (textoAtual) await conferir();
  }

  var paginaSelecao = 0;
  function mostrarSelecao() {
    var painel = el("bwImpSelecao"), grade = el("bwImpItens"), todas = new Map();
    fotos.forEach(function (f) {
      if (!todas.has(f.hash)) todas.set(f.hash, { foto: f, nomes: [] });
      todas.get(f.hash).nomes.push(f.name);
    });
    var lista = Array.from(todas.values()), total = lista.length, porPagina = 12;
    painel.hidden = !total;
    el("bwImpNSelecionadas").textContent = total === 1 ? "1 foto selecionada" : total + " fotos selecionadas";
    paginaSelecao = Math.max(0, Math.min(paginaSelecao, Math.ceil(total / porPagina) - 1));
    grade.innerHTML = lista.slice(paginaSelecao*porPagina, (paginaSelecao+1)*porPagina).map(function (x) {
      var nome = x.foto.name, nomes = x.nomes.join(", ");
      return '<div class="bwFotoItem" title="' + esc(nomes) + '">' + miniatura(x.foto) +
        '<span>' + esc(nome) + '</span><button type="button" data-remover="' + x.foto.hash +
        '" aria-label="Remover foto ' + esc(nomes) + '">Remover</button></div>';
    }).join("");
    el("bwImpPagSelecao").innerHTML = paginar(total, paginaSelecao, porPagina, "data-selecao");
  }

  async function removerFotos(hash) {
    if (ocupado || lendoPlanilha || lendoFotos || !fotos.length) return;
    if (hash && !fotos.some(function (x) { return x.hash === hash; })) return;
    ++revisao;
    if (hash) {
      fotos = fotos.filter(function (x) { return x.hash !== hash; });
      escolhas.forEach(function (valor, linha) { if (valor === hash) escolhas.delete(linha); });
      repeticoes.delete(hash);
    } else {
      fotos = []; escolhas.clear(); repeticoes.clear(); paginaSelecao = 0;
    }
    fotosRepetidas = Array.from(repeticoes.values()).reduce(function (soma, n) { return soma + n; }, 0);
    el("bwImpAvisosFotos").textContent = "";
    limparPrevia();
    atualizarFotos();
    if (textoAtual) await conferir();
    else status(fotos.length ? "Envie o catálogo para conferir as fotos." : "Comece pelo catálogo CSV ou baixe o modelo.");
  }

  function atualizarFotos() {
    var hashes = new Set(fotos.map(function (f) { return f.hash; }));
    el("bwImpQtdFotos").textContent = hashes.size ? (hashes.size === 1 ? "1 foto carregada" : hashes.size + " fotos carregadas") : "Nenhuma foto selecionada";

    el("bwImpFotosRepetidas").textContent = fotosRepetidas ? (fotosRepetidas === 1 ? "1 foto repetida agrupada." : fotosRepetidas + " fotos repetidas agrupadas.") : "";
    el("bwImpLimparFotos").hidden = !fotos.length;
    mostrarSelecao();
    controles();
  }

  async function receberFotos(lista, daBiblioteca) {
    if (!lista.length || ocupado || lendoPlanilha || lendoFotos) return;
    lendoFotos = true; ++revisao;
    el("bwImpAvisosFotos").textContent = "";
    limparPrevia();
    var avisos = [];
    try {
      var novas = [];
      for (var arq of lista) {
        if (/\.zip$/i.test(arq.name)) {
          status("Abrindo " + arq.name + "…");
          try { novas.push.apply(novas, await abrirZIP(arq, function (n) { status("Lendo ZIP… " + n + " fotos"); })); }
          catch (e) { avisos.push(arq.name + ": " + e.message); continue; }
        } else if (/\.(jpe?g|png|webp)$/i.test(arq.name)) novas.push(arq);
        else { avisos.push(arq.name + ": formato não aceito."); continue; }
        if (!daBiblioteca) guardarLocal(arq, "fotos");
      }
      for (var i = 0; i < novas.length; i++) {
        status("Conferindo fotos… " + (i + 1) + " de " + novas.length);
        var f = novas[i];
        if (!f.size || f.size > 20 * 1024 * 1024) { avisos.push(f.name + ": foto vazia ou acima de 20 MB."); continue; }
        var h = await hashFoto(f);
        var nome = chave(f.name), mesmoHash = fotos.some(function (x) { return x.hash === h; });
        if (mesmoHash) { fotosRepetidas++; repeticoes.set(h, (repeticoes.get(h) || 0) + 1); }
        if (!fotos.some(function (x) { return x.hash === h && chave(x.name) === nome; })) {
          fotos.push({ file: f, name: f.name, hash: h });
        }
      }
    } catch (e) { avisos.push(e.message || String(e)); }
    finally {
      lendoFotos = false;
      atualizarFotos();
      controles();
    }
    var geracao = leitura;
    if (textoAtual) await conferir();
    else status(fotos.length ? "Agora envie o catálogo CSV para relacionar os produtos às fotos." : "Selecione as fotos que deseja usar.");
    if (geracao !== leitura) return;
    if (avisos.length) el("bwImpAvisosFotos").textContent = avisos.slice(0, 4).join(" · ") + (avisos.length > 4 ? " · +" + (avisos.length-4) + " avisos" : "");
    controles();
  }

  async function obterCatalogo() {
    var cli = cliente();
    if (!cli) throw new Error("Sem conexão com o servidor.");
    var perfil = await cli.rpc("bw5_commerce", { acao: "perfil", dados: {} });
    if (perfil.error || !perfil.data || perfil.data.fornecedor !== true) throw new Error("Entre com sua conta de fornecedor.");
    var r = await cli.rpc("bw5_commerce", { acao: "catalogo", dados: {} });
    if (r.error) throw r.error;
    if (!r.data || !Array.isArray(r.data.produtos)) throw new Error("Não foi possível consultar o catálogo.");
    return r.data;
  }

  function chavesCatalogo(c) {
    return new Map(c.produtos.map(p=>[String(p.ficha?.sku||"").trim().toUpperCase(),p]).filter(a=>a[0]));
  }

  function liberarMiniaturas() {
    miniaturas.forEach(function (url) { URL.revokeObjectURL(url); });
    miniaturas.clear();
    fecharGaleria();
  }
  function miniatura(f) {
    if (!miniaturas.has(f.hash)) miniaturas.set(f.hash, URL.createObjectURL(f.file));
    return '<img class="bwMini" loading="lazy" decoding="async" alt="" src="' + esc(miniaturas.get(f.hash)) + '">';
  }
  function paginar(total, atual, porPagina, atributo) {
    var paginas = Math.ceil(total / porPagina);
    if (paginas <= 1) return "";
    return (atual ? '<button type="button" class="bwImpLink" ' + atributo + '="-1">Anterior</button>' : "") +
      " Página " + (atual + 1) + " de " + paginas +
      (atual + 1 < paginas ? '<button type="button" class="bwImpLink" ' + atributo + '="1">Próxima</button>' : "");
  }
  function desenharLinhas() {
    var linhas = conf.linhas, porPagina = 40;
    pagina = Math.max(0, Math.min(pagina, Math.ceil(linhas.length / porPagina) - 1));
    el("bwImpRecusadas").innerHTML = linhas.slice(pagina * porPagina, (pagina + 1) * porPagina).map(function (x) {
      var capa = x.capa, f = capa.foto;
      var acao = x.duplicado ? "—" : capa.link ? "Link do catálogo" : "";
      if (x.anterior) acao="Mantida";
      if (!x.anterior && !x.duplicado && !demonstracao && (fotos.length || capa.pendente)) {
        var label = f || capa.link ? "Trocar" : fotos.length ? "Escolher capa" : "Enviar fotos";
        acao = '<button type="button" class="bwCapaBotao" data-capa="' + x.linha + '" aria-label="' +
          esc(label + " · " + x.sku) + '">' + (f ? miniatura(f) : "") + '<span>' + label + '</span></button>' +
          (capa.via ? '<small>' + esc(capa.auto ? "Automática · " + capa.via : capa.via) + '</small>' : "") +
          (f ? '<small>' + esc(f.name) + '</small>' : "");
      }
      return "<tr><td>"+esc(x.sku||"—")+"<small>Linha "+x.linha+"</small></td><td>"+esc(x.nome||"—")+"</td><td>"+esc(x.categoria||"—")+
        "</td><td>"+(x.preco>0?moeda(x.preco):"—")+"</td><td>"+esc(x.estoque||"—")+"</td><td>"+acao+"</td><td><b>"+esc(x.estado)+"</b><small>"+esc(x.detalhes)+"</small></td></tr>";
    }).join("");
    el("bwImpLimite").innerHTML = paginar(linhas.length, pagina, porPagina, "data-pag");
  }
  function fecharGaleria() {
    linhaGaleria = 0;
    opcoesGaleria = [];
    el("bwImpGaleria").hidden = true;
    el("bwImpGrade").innerHTML = "";
  }
  function abrirGaleria(x) {
    if (!x || !conf || x.duplicado || ocupado || lendoFotos || lendoPlanilha) return;
    if (!fotos.length) { el("bwImpFotos").click(); return; }
    linhaGaleria = x.linha; paginaGaleria = 0;
    var sugestoes = new Set(x.capa.sugeridas || []), selecionada = x.capa.foto?.hash;
    var unicas = new Map();
    fotos.forEach(function (f) { if (!unicas.has(f.hash)) unicas.set(f.hash, f); });
    function ordem(f) { return f.hash === selecionada ? 0 : sugestoes.has(f.hash) ? 1 : 2; }
    opcoesGaleria = Array.from(unicas.values()).sort(function (a,b) { return ordem(a)-ordem(b); });
    el("bwImpTituloFoto").textContent = "Escolha a capa de " + (x.nome || x.sku || "linha " + x.linha);
    el("bwImpSkuFoto").textContent = (x.sku || "Sem SKU") + " · linha " + x.linha;
    el("bwImpGaleria").hidden = false;
    el("bwImpBuscaFoto").value = "";
    el("bwImpBuscaFoto").hidden = opcoesGaleria.length <= 12;
    el("bwImpDesfazer").hidden = !escolhas.has(linhaGaleria);
    desenharGaleria();
  }
  function desenharGaleria() {
    var busca = chave(el("bwImpBuscaFoto").value), porPagina = 12;
    var lista = opcoesGaleria.filter(function (f) { return !busca || chave(f.name).includes(busca); });
    paginaGaleria = Math.max(0, Math.min(paginaGaleria, Math.ceil(lista.length/porPagina)-1));
    var atual = conf.linhas.find(function (x) { return x.linha === linhaGaleria; })?.capa.foto?.hash;
    el("bwImpGrade").innerHTML = lista.slice(paginaGaleria*porPagina,(paginaGaleria+1)*porPagina).map(function (f) {
      return '<button type="button" data-foto="' + f.hash + '" aria-pressed="' + (atual === f.hash) + '" title="' + esc(f.name) + '">' +
        miniatura(f) + '<span>' + esc(f.name) + '</span></button>';
    }).join("") || '<p class="bwImpNota">Nenhuma foto encontrada.</p>';
    el("bwImpPagFotos").innerHTML = paginar(lista.length, paginaGaleria, porPagina, "data-gal");
  }
  function selecionarCapa(hash) {
    if (!conf || ocupado || lendoFotos || lendoPlanilha || !linhaGaleria || !catalogoAtual) return;
    if (hash) {
      if (!opcoesGaleria.some(function (f) { return f.hash === hash; })) return;
      escolhas.set(linhaGaleria, hash);
    } else escolhas.delete(linhaGaleria);
    var linha = linhaGaleria;
    fecharGaleria();
    var c = ler(textoAtual, chavesCatalogo(catalogoAtual));
    if (c.erro) { limparPrevia(); status(c.erro); return; }
    exibirPrevia(c);
    var x = c.linhas.find(function (r) { return r.linha === linha; });
    status((hash ? "Capa escolhida para " + (x.sku || "a linha " + linha) + "." : "Escolha desfeita.") +
      (c.prontas.length ? " Confira a prévia antes de publicar." : " Confira as pendências na prévia."));
  }

  function bloqueio(c) {
    return demonstracao || !c || !c.prontas.length || (substituir && (c.recusadas.length>0 || !catalogoAtual?.loja?.ativa));
  }
  function exibirPrevia(c) {
    conf=c;
    var duplicadas=c.recusadas.filter(x=>x.duplicado).length;
    var atualizar=c.prontas.filter(x=>x.anterior).length;
    el("bwImpIdentificados").textContent=c.identificados;
    el("bwImpProntos").textContent=c.prontas.length+c.ignoradas.length;
    el("bwImpErros").textContent=c.recusadas.length;
    el("bwImpTotalExportar").textContent=bloqueio(c)?0:c.prontas.length;
    var novos=c.prontas.length-atualizar;
    el("bwImpResumo").textContent=[novos ? novos+(novos===1?" novo":" novos"):"",atualizar?atualizar+" para atualizar":"",
      c.ignoradas.length?c.ignoradas.length+(c.ignoradas.length===1?" ignorado":" ignorados"):"",
      duplicadas ? duplicadas+(duplicadas===1?" duplicado":" duplicados"):""].filter(Boolean).join(" · ");
    el("bwImpPublicaveis").textContent=demonstracao ? "Exemplo para teste. Escolha seu arquivo para exportar." :
      !catalogoAtual?.loja?.ativa ? "A loja está inativa. Os novos produtos ficarão pausados." :
      c.prontas.some(x=>Number(valor(x,"Estoque_Disponivel"))===0) ? "Produtos sem estoque ficam fora da vitrine." : "";
    c.linhas=c.prontas.concat(c.ignoradas,c.recusadas).map(x=>({
      linha:x.linha,sku:valor(x,"SKU"),nome:valor(x,"Nome_Produto"),categoria:x.anterior?.ficha?.categoria||valor(x,"Categoria"),
      preco:centavos(valor(x,"Custo_Atacado_BRL")),estoque:valor(x,"Estoque_Disponivel"),capa:x.capa,duplicado:x.duplicado,anterior:x.anterior,
      estado:x.duplicado?"Duplicado":x.motivos?"Corrigir":x.motivo || (x.anterior?"Atualizar":"Novo"),
      detalhes:x.motivos?.join(" ") || (x.anterior&&!x.motivo?"Antes: "+moeda(x.anterior.custo)+" · "+x.anterior.estoque+" un.":"")
    })).sort((a,b)=>a.linha-b.linha);
    var ajustadas=c.linhas.filter(x=>x.capa.auto&&!x.duplicado).length;
    el("bwImpAuto").textContent=ajustadas ? (ajustadas===1?"1 capa associada automaticamente.":ajustadas+" capas associadas automaticamente."):"";
    el("bwImpacto").textContent=substituir ? c.recusadas.length ? "Corrija as linhas com erro antes de substituir a vitrine." :
      c.pausar.length+" produto(s) ausente(s) serão pausados. Nenhum cadastro será apagado." : "";
    desenharLinhas();
    if(fotos.length && c.linhas.length===1 && c.linhas[0].capa.pendente && !c.linhas[0].duplicado) abrirGaleria(c.linhas[0]);
    else fecharGaleria();
    var precisaCompletar=c.recusadas.some(x=>!x.duplicado && !x.anterior && complementos.some(k=>!valor(x,k)));
    if(precisaCompletar) {
      el("bwExtras").open=true;
      el("bwMapaAviso").textContent="Complete os dados que faltam na seção de embalagem e campos em branco.";
    }
    el("bwImpResultado").hidden=false;
    el("bwImpExecutar").textContent=demonstracao?"Exemplo · somente prévia":"Exportar para o catálogo";
    controles();
  }
  async function conferir(local) {
    if (!textoAtual || ocupado || lendoPlanilha || lendoFotos) return;
    var rodada=++revisao;
    limparPrevia();
    el("bwEtapa3").hidden=false;
    el("bwMapaAviso").textContent="";
    status("Conferindo os produtos…");
    try {
      var consultado=demonstracao?{produtos:[],loja:{ativa:true}}:local && catalogoAtual ? catalogoAtual : await obterCatalogo();
      if(rodada!==revisao || !textoAtual || lendoPlanilha || lendoFotos)return;
      catalogoAtual=consultado;
      if(!demonstracao) exibirFornecedor(consultado);
      var c=ler(textoAtual,chavesCatalogo(consultado));
      if(c.erro) {el("bwMapaAviso").textContent=c.erro;status(c.erro);el("bwEtapa3").hidden=true;return;}
      exibirPrevia(c);
      status(c.recusadas.length?"Confira as linhas marcadas na tabela. Só os itens válidos serão enviados.":"");
    }catch(e){if(rodada===revisao)status("Não foi possível conferir o catálogo. "+(e.message||e));}
  }
  function assinatura(c){
    return JSON.stringify([c.prontas.map(x=>[x.linha,x.capa.foto?.hash,x.capa.link,x.anterior?.id,x.anterior?.versao,x.anterior?.estoque,x.anterior?.ativo]),c.pausar.map(x=>[x.id,x.versao,x.estoque]),c.recusadas.map(x=>x.linha)]);
  }
  async function editarExistente(cli,p,item) {
    if(!p.id || p.versao==null || p.estoque==null)throw Error("Cadastro incompleto. Confira em Meus produtos.");
    var dados={id:p.id,versao:p.versao,antes:p.estoque,titulo:p.titulo,descricao:p.descricao,foto:p.foto||"",ficha:p.ficha,
      custo:item?centavos(valor(item,"Custo_Atacado_BRL")):p.custo,estoque:item?Number(valor(item,"Estoque_Disponivel")):p.estoque,ativo:item?!!p.ativo:false};
    var r=await cli.rpc("bw53_produto",{dados});
    if(r.error || r.data!==p.id)throw Error(r.error?.message || "Atualização não confirmada.");
  }
  async function gravar() {
    if (ocupado || lendoPlanilha || lendoFotos || bloqueio(conf)) return;
    var cli = cliente();
    if (!cli) { status("Sem conexão com o servidor. Recarregue a página."); return; }
    var alteracoes=conf.prontas.filter(x=>x.anterior).length;
    if((alteracoes || substituir) && !window.confirm("Confirmar a exportação?\n"+(conf.prontas.length-alteracoes)+" novos produtos\n"+alteracoes+" atualizações de preço ou estoque\n"+conf.pausar.length+" produtos a pausar"+(conf.pausar.length?"\n"+conf.pausar.slice(0,6).map(p=>p.titulo).join(", ")+(conf.pausar.length>6?"…":""):"")))return;
    var atualizados=0, pausados=0, iniciou=false;
    ocupado = true; controles();
    el("bwImpFinal").hidden = true;
    var total = 0, publicados = 0, falhas = [], recusadosPublicacao = [], errosPublicacao = [], produtos = [];
    try {
      // Revalidar imediatamente antes de qualquer gravação, inclusive após uma tentativa parcial.
      catalogoAtual = await obterCatalogo();
      var atual = ler(textoAtual, chavesCatalogo(catalogoAtual));
      if (atual.erro) throw new Error(atual.erro);
      if (bloqueio(atual) || assinatura(atual)!==assinatura(conf)) {
        exibirPrevia(atual);
        status("O catálogo mudou. Confira a nova prévia e confirme novamente.");
        return;
      }
      var urls = Object.create(null);
      var unicas = new Map();
      atual.prontas.forEach(function (item) {
        if (item.capa.foto) unicas.set(item.capa.foto.hash, item.capa.foto);
      });
      var necessarias = Array.from(unicas.values());
      for (var i = 0; i < necessarias.length; i++) {
        var f = necessarias[i];
        status("Enviando fotos… " + (i + 1) + " de " + necessarias.length);
        if (!urlsEnviadas[f.hash]) {
          var d = await comprimir(f.file);
          var nome = nome32();
          var up = await cli.storage.from(BUCKET).upload(nome, blobDe(d), { contentType: "image/jpeg" });
          if (up.error) throw up.error;
          urlsEnviadas[f.hash] = cli.storage.from(BUCKET).getPublicUrl(nome).data.publicUrl;
        }
        urls[f.hash] = urlsEnviadas[f.hash];
      }
      produtos = atual.prontas.filter(x=>!x.anterior).map(function (x) { return produtoDe(x, urls); });
      if (produtos.some(function (p) { return !p.foto; })) throw new Error("Há produtos sem foto. Nenhum produto foi gravado.");
      iniciou=true;
      for (var p = 0; p < produtos.length; p += LOTE_MAX) {
        var lote = produtos.slice(p, p + LOTE_MAX);
        status("Importando " + Math.min(p + LOTE_MAX, produtos.length) + " de " + produtos.length + " produtos…");
        var r = await cli.rpc("bw56_importar_lote", { dados: lote });
        if (r.error) { falhas.push("Lote " + (p + 1) + "–" + (p + lote.length) + ": " + r.error.message); continue; }
        var resposta = r.data || {}, rejeitados = new Set(), skus = [];
        total += Number(resposta.gravados || 0);
        (resposta.falhas || []).forEach(function (f) {
          rejeitados.add(Number(f.posicao));
          falhas.push("SKU " + (lote[Number(f.posicao)-1]?.ficha.sku || "?") + ": " + f.erro);
        });
        lote.forEach(function (produto, i) { if (!rejeitados.has(i + 1)) skus.push(produto.ficha.sku); });
        if (!skus.length) continue;
        if (skus.length !== Number(resposta.gravados || 0)) { errosPublicacao.push("O servidor não confirmou os SKUs deste lote; confira em Meus produtos."); continue; }
        status("Disponibilizando na vitrine… " + total + " importado(s)");
        var pub = await cli.rpc("bw57_publicar_lote", { dados: { skus: skus } });
        if (pub.error) errosPublicacao.push(pub.error.message || "Não foi possível publicar este lote.");
        else {
          publicados += Number((pub.data || {}).ativados || 0);
          recusadosPublicacao.push.apply(recusadosPublicacao, (pub.data || {}).recusados || []);
        }
      }
      for(var item of atual.prontas.filter(x=>x.anterior)){
        status("Atualizando "+valor(item,"SKU")+"…");
        try {await editarExistente(cli,item.anterior,item);atualizados++;}
        catch(erro){falhas.push(valor(item,"SKU")+" — "+erro.message);}
      }
      if(atual.pausar.length) {
        if(falhas.length || errosPublicacao.length || recusadosPublicacao.length || total!==produtos.length || publicados!==produtos.length) {
          falhas.push("Houve pendências. Os produtos ausentes foram mantidos.");
        } else {
          for(var pendente of atual.pausar){
            status("Pausando "+pendente.titulo+"…");
            try {await editarExistente(cli,pendente,null);pausados++;}
            catch(erro){falhas.push("Pausas interrompidas em "+pendente.titulo+" — "+erro.message);break;}
          }
        }
      }
    } catch (e) {
      falhas.push(e.message || String(e));
    } finally {
      ocupado = false;
      controles();
      if (iniciou || falhas.length) {
        el("bwImpFinal").hidden = false;
        var detalhes = falhas.concat(errosPublicacao, recusadosPublicacao.map(function (f) { return (f.titulo || "Produto") + ": " + (f.motivo || "Confira o cadastro"); }));
        el("bwImpFinal").innerHTML = "<h3>Resultado da importação</h3><p><strong>" + total + "</strong> importado(s) · <strong>" + publicados + "</strong> publicado(s) na vitrine · <strong>" + Math.max(0,total-publicados) + "</strong> ainda não confirmados como publicados.</p>" +
          (detalhes.length ? '<details class="bwErro" open><summary>' + detalhes.length + ' aviso(s)</summary><ul>' + detalhes.slice(0, 20).map(function (f) { return "<li>" + esc(f) + "</li>"; }).join("") + '</ul>' + (detalhes.length>20 ? '<p>Confira os demais em Meus produtos.</p>' : '') + '</details>' : "");
        el("bwImpFinal").innerHTML+="<p>"+atualizados+" atualizados · "+pausados+" pausados</p>";
        if (iniciou) {
          conf = null; catalogoAtual=null;
          el("bwImpResultado").hidden=true;
          el("bwSubstituir").checked=false; substituir=false;
          el("bwImpExecutar").hidden = true;
          el("bwImpNovo").hidden = false;
          status(total || atualizados || pausados ? "Envio concluído. Confira o resultado e os produtos pendentes em Meus produtos." : "Nenhum produto confirmado pelo servidor. Confira os avisos e tente uma nova importação.");
        } else status("Não foi possível concluir o envio. Confira o aviso e tente novamente.");
        controles();
      }
    }
  }

  async function publicarTodos(evento) {
    var cli = cliente();
    if (!cli) { alert("Sem conexão com o servidor."); return; }
    var b = evento?.currentTarget, rotulo = b?.textContent;
    if (b) { b.disabled = true; b.textContent = "Publicando…"; }
    try {
      var r = await cli.rpc("bw57_publicar_lote", { dados: {} });
      if (r.error) throw r.error;
      var d = r.data || {};
      var rec = d.recusados || [];
      alert(d.ativados + " produto(s) publicados." + (rec.length ? "\n\n" + rec.length + " não puderam ser publicados:\n" +
        rec.slice(0, 5).map(function (x) { return "• " + x.titulo + " — " + x.motivo; }).join("\n") : ""));
    } catch (e) {
      alert("Não foi possível publicar: " + (e.message || e));
    } finally {
      if (b) { b.disabled = false; b.textContent = rotulo; }
    }
  }

  function modelo() {
    var e = { SKU: "BW-TESTE-01", Nome_Produto: "Produto de exemplo", Marca: "Barber World",
      Categoria: "Acessórios", Descricao_Completa: "Produto de teste, sem links.", Custo_Atacado_BRL: "12,20",
      Estoque_Disponivel: "5", Peso_g: "100", Altura_cm: "10", Largura_cm: "5",
      Comprimento_cm: "5", Arquivo_Foto: "BW-TESTE-01.jpg" };
    // O modelo oferece somente os campos necessários e os dois complementos mais utilizados.
    // CSVs anteriores de 24 colunas continuam aceitos.
    var simples = ["SKU", "Nome_Produto", "Marca", "Categoria", "Descricao_Completa",
      "Custo_Atacado_BRL", "Preco_Sugerido_Venda_BRL", "Estoque_Disponivel", "EAN_GTIN",
      "Peso_g", "Altura_cm", "Largura_cm", "Comprimento_cm", "Arquivo_Foto"];
    return "\uFEFF" + simples.join(";") + "\r\n" + simples.map(function (c) { return e[c] || ""; }).join(";") + "\r\n";
  }

  function baixarModelo() {
    var url = URL.createObjectURL(new Blob([modelo()], { type: "text/csv;charset=utf-8" }));
    var a = document.createElement("a");
    a.href = url; a.download = "barber_world_modelo_produtos.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ---- Interface ---------------------------------------------------------

  function garantirDialogo() {
    var d = el("bwImpDlg");
    if (!d) { d = document.createElement("dialog"); d.id = "bwImpDlg"; document.body.appendChild(d); }
    return d;
  }

  function fechar() {
    if (ocupado || lendoPlanilha || lendoFotos) return;
    ++revisao; ++leitura;
    escolhas.clear(); pagina = 0; liberarMiniaturas();
    ++versaoVitrine; vitrine=[]; fonte=null; fotos = []; textoAtual = ""; conf = null; catalogoAtual = null;
    var d = el("bwImpDlg");
    if (d && d.close) d.close(); else if (d) d.removeAttribute("open");
  }

  function reiniciar() {
    if (ocupado || lendoFotos || lendoPlanilha) return;
    opcoesIniciais();
    arquivoSelecionado = false; paginaSelecao = 0; repeticoes.clear();
    el("bwImpSelecao").open = false;
    ++revisao; ++leitura;
    escolhas.clear(); pagina = 0; liberarMiniaturas();
    textoAtual = ""; fotos = []; fotosRepetidas = 0; conf = null; catalogoAtual = null;
    urlsEnviadas = Object.create(null);
    var d = garantirDialogo();
    d.querySelectorAll("input[type=file]").forEach(function (x) { x.value = ""; });
    el("bwImpNome").textContent = "";
    el("bwImpAvisosFotos").textContent = "";
    el("bwImpNovo").hidden = true;
    el("bwImpExecutar").textContent = "Exportar para o catálogo";
    atualizarFotos();
    limparPrevia();
    status("");
    d.scrollTop = 0;
  }

  function abrirImportador() {
    estilo();
    var d = garantirDialogo();
    if (d.open) return;
    montarDialogo();
    reiniciar();
    if (d.showModal) d.showModal(); else d.setAttribute("open", "");
    var turno=leitura;
    obterCatalogo().then(function(loja){if(turno===leitura && d.open)exibirFornecedor(loja);}).catch(function(){});
  }

  function estilo() {
    if (el("bwImpEstilo")) return;
    var s = document.createElement("style");
    s.id = "bwImpEstilo";
    s.textContent = [
      ".bwImpMenu{margin:18px 0;color:#f5f3ef}.bwImpMenu h3{font-size:20px;margin:0 0 12px}.bwImpMenu .bwImpLista{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:12px}.bwImpMenu button.bwImpItem{display:flex;align-items:center;justify-content:flex-start;gap:14px;text-align:left;min-height:100px;width:100%;padding:18px;border:1px solid #41464b;border-radius:16px;background:#24292e;color:#f5f3ef;white-space:normal;box-sizing:border-box}.bwImpMenu button.bwImpPrincipal{background:#30251f;border-color:#c58a58}.bwImpMenu .bwImpBadge{display:grid;place-items:center;flex:0 0 44px;height:44px;border-radius:12px;background:#453328;color:#edb382;font-size:27px}.bwImpMenu .bwImpItem span:last-child{display:grid;gap:5px;min-width:0}.bwImpMenu .bwImpItem b{font-size:17px;line-height:1.25}.bwImpMenu .bwImpItem small{font-size:13px;line-height:1.4;color:#c5c9cb}.bwImpMenu button:focus-visible{outline:2px solid #e0a36d;outline-offset:3px}.bwImpMais{margin-top:12px;font-size:14px;color:#d6a06f}.bwImpMais summary{cursor:pointer;padding:10px 0}.bwImpMais button{min-height:44px;white-space:normal}.bwImpMenu button:hover{border-color:#e0a36d}@media(max-width:560px){.bwImpMenu .bwImpLista{grid-template-columns:1fr}.bwImpMenu button.bwImpItem{min-height:78px;padding:14px}}",
      `#bwImpDlg,.bwLibDialog{position:fixed;inset:0;margin:auto;color-scheme:light;background:#f4f5f7;color:#1f2937;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;box-sizing:border-box;width:min(1080px,96vw);max-width:96vw;max-height:93vh;max-height:93dvh;overflow:auto;padding:0;border:none;border-radius:16px;box-shadow:0 20px 80px #0006;text-align:left;overscroll-behavior:contain}
#bwImpDlg::backdrop,.bwLibDialog::backdrop{background:#0c1625ab;backdrop-filter:blur(3px)}
#bwImpDlg *, .bwLibDialog *{box-sizing:border-box}
#bwImpDlg [hidden],.bwLibDialog [hidden]{display:none!important}
#bwImpDlg button,.bwLibDialog button{cursor:pointer;border:0;background:none;font:600 14px/1.35 system-ui;color:#214493;white-space:normal;padding:9px 12px;border-radius:8px;min-height:40px}
#bwImpDlg button:disabled,.bwLibDialog button:disabled{cursor:not-allowed;opacity:.55}
#bwImpDlg :focus-visible,.bwLibDialog :focus-visible{outline:3px solid #4a92f7;outline-offset:2px}
#bwImpDlg .bwTopo,.bwLibDialog header{display:flex;align-items:center;gap:14px;background:#1e3a8a;color:#fff;padding:20px 26px;position:relative;top:0}
#bwImpDlg .bwMarca{display:flex;align-items:center;gap:12px;flex:1;min-width:0}
#bwImpDlg .bwMarca>span{font-size:27px}
#bwImpDlg .bwMarca small{display:block;color:#dbe6ff;font-size:13px;overflow-wrap:anywhere}
#bwImpDlg h2,.bwLibDialog h2{font-size:22px;line-height:1.3;letter-spacing:-.4px;color:inherit;margin:0;font-weight:750}
#bwImpDlg nav{display:flex;position:static;gap:10px;background:transparent;width:auto;padding:0}
#bwImpDlg nav button{border:1px solid #ffffff73;color:white;font-weight:500}
#bwImpDlg nav button[aria-pressed=true]{background:white;color:#1e3a8a}
#bwImpDlg #bwImpFechar,.bwLibDialog #bwLibFechar{color:white;font-size:25px;line-height:1;width:40px;padding:0}
#bwImpDlg #bwImpFechar:hover,.bwLibDialog #bwLibFechar:hover{background:#ffffff25}
#bwConteudo{padding:24px}
#bwImpDlg .bwCard{background:white;box-shadow:0 1px 4px #0c182211;border:1px solid #e7eaf0;border-radius:14px;padding:24px;margin:0 0 20px;min-width:0}
#bwImpDlg .bwCard:last-child{margin-bottom:0}
#bwImpDlg h3,#bwImpDlg h4{color:#1f2937;font-size:19px;line-height:1.4;margin:0;font-weight:720}
#bwImpDlg h4{font-size:16px;margin-top:12px}
#bwImpDlg p,.bwLibDialog p{font-size:14px;color:#54657b;margin:10px 0 15px;overflow-wrap:anywhere}
#bwImpDlg p:empty{display:none}
#bwImpDlg small{color:#53657b;font-size:13px}
#bwImpDlg .bwCabFoto{display:flex;align-items:center;justify-content:space-between;gap:10px}
#bwImpDlg #bwDrop{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:255px;border:2px dashed #94a6c8;border-radius:14px;background:#f8fafc;color:#586b83;padding:22px}
#bwImpDlg #bwDrop.bwSobre{background:#e8f0ff;border-color:#214493}
#bwImpDlg #bwDrop.bwCompacto{margin-top:10px;min-height:0;padding:12px 16px;border:1px solid #dae2f0;flex-direction:row;justify-content:space-between}
#bwImpDlg #bwImpNome{overflow-wrap:anywhere;min-width:0}
#bwImpDlg #bwDrop.bwCompacto button{flex-shrink:0}
#bwImpDlg #bwPapel{width:34px;height:43px;margin-bottom:6px;background:linear-gradient(#9aabc9,#9aabc9) 8px 18px/18px 2px no-repeat,linear-gradient(#9aabc9,#9aabc9) 8px 24px/18px 2px no-repeat,linear-gradient(#9aabc9,#9aabc9) 8px 30px/13px 2px no-repeat,linear-gradient(45deg,#acbdd9 50%,transparent 50%) top right/12px 12px no-repeat,#e0e7f4;clip-path:polygon(0 0,22px 0,100% 12px,100% 100%,0 100%);border-radius:3px}
#bwImpDlg #bwArraste{font-size:17px}
#bwImpDlg button.bwPrim,.bwLibDialog .bwImpImportar{background:#1e3a8a;color:#fff;padding:12px 22px;font-weight:550;font-size:16px;border-radius:9px}
#bwImpDlg button.bwPrim:hover:not(:disabled),.bwLibDialog .bwImpImportar:hover:not(:disabled){background:#254ca9}
#bwImpDlg button.bwPrim:disabled{background:#879bb6;opacity:1}
#bwImpDlg button.bwSec,#bwImpDlg .bwCapaBotao{border:1px solid #b6c8e1;background:#f5f8ff}
#bwImpDlg .bwOpcoes{display:flex;flex-wrap:wrap;align-items:center;gap:5px 18px;margin-top:10px;font-size:14px}
#bwImpDlg .bwImpLink{padding:6px 0;font-weight:550;text-decoration:underline;text-underline-offset:3px}
#bwImpDlg .bwCampos{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px 18px;margin-top:14px}
#bwImpDlg .bwCampos label{display:block;color:#475569;font:500 14px/1.5 system-ui}
#bwImpDlg select,#bwImpDlg input:not([type=checkbox]):not([type=file]){background:#fff;color:#17263a;border:1px solid #cbd5e1;border-radius:7px;display:block;font:15px system-ui;width:100%;height:43px;margin-top:5px;padding:8px 10px;min-width:0}
#bwImpDlg details{margin-top:12px}
#bwImpDlg summary{cursor:pointer;color:#22448f;font-size:14px;font-weight:600;padding-block:8px}
#bwImpDlg .bwChecks,#bwImpDlg #bwFotosGrupo{border-top:1px solid #e2e8f0;margin-top:16px;padding-top:6px}
#bwImpDlg .bwChecks label,#bwImpDlg .bwCheck{display:flex;gap:9px;align-items:center;cursor:pointer;font-size:14px;margin:8px 0}
#bwImpDlg input[type=checkbox],.bwLibDialog input[type=checkbox]{width:17px;height:17px;flex:none;margin:0;accent-color:#1e40af}
#bwImpDlg .bwStats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:16px 0}
#bwImpDlg .bwStats div{padding:16px 14px;border-radius:11px;background:#f6f8fc;color:#53657b;font-size:14px}
#bwImpDlg .bwStats b{display:block;font-size:25px;color:#172336}
#bwImpDlg #bwImpConf{overflow:auto;max-height:375px;margin:16px 0}
#bwImpDlg table{border-collapse:collapse;min-width:730px;width:100%;font-size:14px;background:#fff;color:#253243;text-align:left}
#bwImpDlg th,#bwImpDlg td{padding:11px 9px;vertical-align:top;text-align:left;border-bottom:1px solid #e4e9ef;overflow-wrap:anywhere;min-width:84px;max-width:210px}
#bwImpDlg th{background:#eff3f8;position:sticky;top:0;color:#1e293b}
#bwImpDlg td small{display:block;margin:4px 0 0;font-size:12px}
#bwImpDlg #bwImpLimite,#bwImpDlg #bwImpPagFotos,#bwImpDlg #bwImpPagSelecao,#bwImpDlg #bwPagVitrine{text-align:center;font-size:14px}
#bwImpDlg #bwImpLimite button,#bwImpDlg #bwImpPagFotos button,#bwImpDlg #bwImpPagSelecao button,#bwImpDlg #bwPagVitrine button{margin:0 12px}
#bwImpDlg #bwImpGrade,#bwImpDlg #bwImpItens{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(108px,100%),1fr));gap:10px;margin:12px 0}
#bwImpDlg .bwMini{display:block;width:100%;aspect-ratio:1;object-fit:contain;border-radius:6px;background:white}
#bwImpDlg #bwImpGaleria,#bwImpDlg #bwImpFinal{background:#f6f9ff;border:1px solid #dce5f4;border-radius:12px;padding:16px;margin:14px 0}
#bwImpDlg #bwImpGrade button,#bwImpDlg .bwFotoItem{display:grid;gap:5px;background:#fff;border:1px solid #d6ddec;padding:6px;border-radius:9px;text-align:center;min-width:0}
#bwImpDlg #bwImpGrade button:hover,#bwImpDlg #bwImpGrade button[aria-pressed=true]{outline:2px solid #2e56b9}
#bwImpDlg #bwImpGrade span,#bwImpDlg .bwFotoItem span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
#bwImpDlg .bwCapaBotao{padding:6px;font-size:12px}
#bwImpDlg .bwCapaBotao img{width:46px;height:46px;margin:auto}
#bwImpDlg .bwFotoItem button,#bwImpDlg #bwImpLimparTudo,.bwLibDialog .bwLibApagar{color:#a03528}
#bwImpDlg #bwAjuda,#bwImpDlg #bwMapaAviso,#bwImpDlg #bwImpacto,#bwImpDlg .bwErro{color:#9a4319}
#bwImpDlg #bwProdutos{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,195px),1fr));gap:16px}
#bwImpDlg #bwProdutos article{border:1px solid #e0e6ef;border-radius:12px;padding:12px;overflow-wrap:anywhere}
#bwImpDlg #bwProdutos img{width:100%;height:145px;object-fit:contain;margin-bottom:8px}
#bwImpDlg #bwProdutos strong{display:block;font-size:18px;color:#1e3a8a;margin-top:8px}
.bwLibDialog{width:min(560px,95vw);background:#fff;padding:20px}
.bwLibDialog header{margin:-20px -20px 18px;justify-content:space-between}
.bwLibDialog .bwLibLinha,.bwLibDialog .bwLibItem{display:flex;align-items:center;gap:12px}
.bwLibDialog .bwLibLinha{padding:12px 0;border-top:1px solid #dbe2ee}
.bwLibDialog .bwLibItem{cursor:pointer;flex:1;min-width:0;overflow-wrap:anywhere}
.bwLibDialog .bwLibItem small{display:block;color:#53657b}
.bwLibDialog .bwImpImportar{width:100%;margin-top:16px}
@media(max-width:810px){#bwImpDlg .bwTopo{flex-wrap:wrap;padding:16px;gap:10px}#bwImpDlg nav{order:3;width:100%}#bwImpDlg nav button{flex:1;padding:8px;font-size:13px}#bwImpDlg .bwCampos{grid-template-columns:repeat(2,minmax(0,1fr))}#bwConteudo{padding:14px}#bwImpDlg h2{font-size:19px}}
@media(max-width:560px){#bwImpDlg{width:100vw;max-width:100vw;max-height:97dvh;margin:auto auto 0;border-radius:15px 15px 0 0}#bwImpDlg .bwCard{padding:15px;margin-bottom:12px}#bwImpDlg .bwCampos{grid-template-columns:1fr;gap:10px}#bwImpDlg .bwStats{grid-template-columns:repeat(2,1fr);gap:8px}#bwImpDlg .bwStats div{padding:10px}#bwImpDlg h3{font-size:17px}#bwImpDlg #bwDrop{min-height:190px;padding:14px}#bwImpDlg #bwDrop.bwCompacto{flex-direction:column;align-items:stretch}#bwImpDlg #bwArraste{display:none}#bwImpDlg button.bwPrim{width:100%}#bwImpDlg .bwOpcoes{gap:0 14px}#bwImpDlg .bwMarca>span{display:none}#bwImpDlg .bwImpLink{font-size:13px}#bwConteudo{padding:10px 10px calc(12px + env(safe-area-inset-bottom))}#bwImpDlg #bwImpItens,#bwImpDlg #bwImpGrade{grid-template-columns:repeat(2,minmax(0,1fr))}}
`
    ].join("");
    document.head.appendChild(s);
  }

  function estadoArquivo() {
    el("bwImpNome").hidden=!arquivoSelecionado;
    el("bwImpLimparTudo").hidden=!(arquivoSelecionado || fotos.length);
    el("bwFotosGrupo").hidden=demonstracao;
    ["bwIntro","bwPapel","bwArraste","bwTipo"].forEach(id=>el(id).hidden=arquivoSelecionado);
    el("bwDrop").className=arquivoSelecionado ? "bwCompacto" : "";
  }
  function exibirFornecedor(c) {
    el("bwFornecedor").textContent=c?.loja?.nome ? "Fornecedor · "+c.loja.nome : "Barber World";
  }
  function mostrarVitrine() {
    var termo=chave(el("bwBusca").value), categoria=el("bwCat").value, esgotados=el("bwEsgotado").checked;
    var lista=vitrine.filter(p=>(!categoria || p.ficha?.categoria===categoria) && (esgotados || p.estoque>0) &&
      chave(p.titulo+" "+(p.ficha?.sku||"")).includes(termo));
    paginaVitrine=Math.max(0,Math.min(paginaVitrine,Math.ceil(lista.length/24)-1));
    el("bwContagem").textContent=lista.length ? lista.length===1?"1 produto":lista.length+" produtos" : "Nenhum produto encontrado.";
    el("bwProdutos").innerHTML=lista.slice(paginaVitrine*24,paginaVitrine*24+24).map(p=>
      '<article>'+(/^https:\/\/[^/\s@]+\/\S+$/.test(p.foto)?'<img loading="lazy" referrerpolicy="no-referrer" alt="" src="'+esc(p.foto)+'">':"")+
      '<small>'+esc(p.ficha?.categoria)+' · '+esc(p.ficha?.sku)+'</small><h4>'+esc(p.titulo)+'</h4><strong>'+moeda(p.custo)+'</strong><p>'+
      (p.estoque>0?Number(p.estoque)+" em estoque":"Esgotado")+'</p></article>').join("");
    el("bwPagVitrine").innerHTML=paginar(lista.length,paginaVitrine,24,"data-vitrine");
  }
  async function mudarAba(ver) {
    if(ocupado || lendoFotos || lendoPlanilha)return;
    var id=++versaoVitrine;
    el("bwArquivo").hidden=ver; el("bwVitrine").hidden=!ver;
    el("bwTabArquivo").setAttribute("aria-pressed",String(!ver));
    el("bwTabVitrine").setAttribute("aria-pressed",String(ver));
    el("bwImpDlg").scrollTop=0;
    if(!ver)return;
    vitrine=[]; paginaVitrine=0;
    el("bwProdutos").innerHTML=el("bwPagVitrine").innerHTML="";
    el("bwContagem").textContent="Consultando a vitrine…";
    el("bwCat").innerHTML='<option value="">Todas as categorias</option>';
    try {
      var loja=await obterCatalogo();
      if(id!==versaoVitrine)return;
      exibirFornecedor(loja);
      vitrine=loja.loja?.ativa?loja.produtos.filter(p=>p.ativo):[];
      var cats=Array.from(new Set(vitrine.map(p=>p.ficha?.categoria).filter(Boolean))).sort((a,b)=>a.localeCompare(b,"pt-BR"));
      el("bwCat").innerHTML+=cats.map(c=>'<option value="'+esc(c)+'">'+esc(c)+'</option>').join("");
      mostrarVitrine();
      if(!loja.loja?.ativa)el("bwContagem").textContent="Ative sua loja e configure a entrega para exibir os produtos.";
    } catch(e) { if(id===versaoVitrine)el("bwContagem").textContent=e.message; }
  }
  function opcoesIniciais() {
    somenteEstoque=true; substituir=false;
    el("bwSoEstoque").checked=true; el("bwSubstituir").checked=false;
    el("bwMapaAviso").textContent=el("bwAjuda").textContent="";
    el("bwEtapa2").hidden=el("bwEtapa3").hidden=true;
    mapa={};padroes={};fonte=null;demonstracao=false;
  }
  function tratarMudanca(e) {
    if(ocupado||lendoFotos||lendoPlanilha||!fonte)return;
    var campo=e.target.dataset.campo, padrao=e.target.dataset.padrao;
    if(campo) {
      mapa[campo]=Number(e.target.value);
      if(["SKU","Nome_Produto","Arquivo_Foto","EAN_GTIN"].includes(campo)) escolhas.clear();
    } else if(padrao) padroes[padrao]=e.target.value.trim();
    else if(e.target.id==="bwSoEstoque") somenteEstoque=e.target.checked;
    else if(e.target.id==="bwSubstituir") substituir=e.target.checked;
    else return;
    pagina=0;
    conferir(true);
  }
  function instalarEtapas() {
    el("bwTabArquivo").onclick=()=>mudarAba(false);
    el("bwTabVitrine").onclick=()=>mudarAba(true);
    el("bwBusca").oninput=el("bwCat").onchange=el("bwEsgotado").onchange=function(){paginaVitrine=0;mostrarVitrine();};
    el("bwPagVitrine").onclick=e=>{
      var b=e.target.closest("button[data-vitrine]");
      if(b){paginaVitrine+=Number(b.dataset.vitrine);mostrarVitrine();el("bwVitrine").scrollIntoView({block:"start"});}
    };
    el("bwEtapa2").onchange=tratarMudanca;
    el("bwPadroes").oninput=function(e) {
      if (!e.target.dataset.padrao || ocupado || lendoFotos || lendoPlanilha) return;
      ++revisao; conf=null; el("bwImpExecutar").disabled=true;
      el("bwImpResultado").hidden=true;
      status("Saia do campo para atualizar a prévia.");
    };
    el("bwPadroes").onfocusout=function(e) {
      if (!conf && e.target.dataset.padrao && fonte && !ocupado) tratarMudanca(e);
    };

    el("bwExemplo").onclick=async function(){
      if(ocupado||lendoFotos||lendoPlanilha)return;
      var exemplo=modelo().replace("BW-TESTE-01.jpg","https://example.invalid/capa.jpg").replace("Produto de exemplo","Pente de acabamento");
      await escolherPlanilha(new File([exemplo],"Exemplo.csv",{type:"text/csv"}),true,true);
    };
    var drop=el("bwDrop");
    drop.ondragover=e=>{e.preventDefault();drop.classList.add("bwSobre");};
    drop.ondragleave=()=>drop.classList.remove("bwSobre");
    drop.ondrop=async e=>{
      e.preventDefault();drop.classList.remove("bwSobre");
      if(ocupado||lendoFotos||lendoPlanilha)return;
      var arquivos=Array.from(e.dataTransfer.files);
      if(arquivos.length!==1 || !/\.(csv|txt|json)$/i.test(arquivos[0].name)) {
        el("bwAjuda").textContent="Arraste apenas um arquivo CSV, TXT ou JSON.";return;
      }
      await escolherPlanilha(arquivos[0]);
    };
  }

  function montarDialogo() {
    var d = garantirDialogo();
    d.innerHTML = `<header class="bwTopo">
 <div class="bwMarca"><span aria-hidden="true">📦</span><div><h2>Exportar para o catálogo</h2><small id="bwFornecedor">Barber World</small></div></div>
 <nav aria-label="Catálogo"><button type="button" id="bwTabArquivo" aria-pressed="true">Exportar arquivo</button><button type="button" id="bwTabVitrine" aria-pressed="false">Catálogo do revendedor</button></nav>
 <button type="button" id="bwImpFechar" aria-label="Fechar">×</button>
</header>
<div id="bwConteudo">
 <div id="bwArquivo">
  <section class="bwCard">
   <div class="bwCabFoto"><h3>1. Escolha o arquivo</h3><button type="button" id="bwImpLimparTudo" class="bwImpLink" hidden>Limpar tudo</button></div>
   <p id="bwIntro">Selecione a planilha com seus produtos. O app identifica as colunas automaticamente.</p>
   <div id="bwDrop">
    <div id="bwPapel" aria-hidden="true"></div>
    <div id="bwArraste"><strong>Arraste a planilha aqui</strong> ou</div>
    <strong id="bwImpNome" hidden></strong>
    <button type="button" id="bwImpEscolherArquivo" class="bwPrim"><span id="bwImpAcaoCatalogo">Escolher arquivo</span></button>
    <small id="bwTipo">CSV, TXT ou JSON</small>
   </div>
   <div class="bwOpcoes"><button type="button" id="bwExemplo" class="bwImpLink">Usar exemplo</button><button type="button" id="bwImpModelo" class="bwImpLink">Baixar modelo CSV</button><button type="button" id="bwImpEscolherBiblioteca" class="bwImpLink">Minha biblioteca</button></div>
   <input type="file" id="bwImpPlanilha" accept=".csv,.txt,.json,text/csv,text/plain,application/json" hidden>
   <input type="file" id="bwImpFotos" accept=".zip,.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden>
   <p id="bwAjuda" role="status"></p>
  </section>
  <section class="bwCard" id="bwEtapa2" hidden>
   <h3>2. Confira as colunas</h3>
   <p>Confira os campos marcados com *. O preço de atacado é o valor que o revendedor paga.</p>
   <div class="bwCampos" id="bwMapa"></div>
   <details id="bwExtras"><summary>Embalagem, código de barras e campos em branco</summary>
    <div id="bwMapaExtra" class="bwCampos"></div>
    <h4>Completar dados em branco</h4>
    <p>Use um valor comum apenas se ele valer para todos os itens com esse campo vazio.</p>
    <div class="bwCampos" id="bwPadroes"></div>
   </details>
   <div id="bwFotosGrupo">
    <div class="bwOpcoes"><button type="button" class="bwSec" id="bwImpEscolherZip"><span id="bwImpAcaoFotos">Enviar fotos</span></button><span id="bwImpQtdFotos"></span><small>JPG, PNG, WEBP ou ZIP</small></div>
    <p id="bwImpAvisosFotos" role="status"></p><p id="bwImpFotosRepetidas"></p>
    <details id="bwImpSelecao" hidden><summary><b id="bwImpNSelecionadas"></b> · Ver e remover</summary>
     <div id="bwImpItens"></div><div id="bwImpPagSelecao"></div><button type="button" id="bwImpLimparFotos" class="bwImpLink" hidden>Limpar fotos selecionadas</button>
    </details>
   </div>
   <div class="bwChecks">
    <label><input id="bwSoEstoque" type="checkbox" checked>Exportar somente produtos com estoque</label>
    <label><input id="bwSubstituir" type="checkbox">Substituir a vitrine e pausar produtos ausentes do arquivo</label>
    <small>Para SKUs já cadastrados, só o preço de atacado e o estoque serão atualizados. Produtos pausados continuam pausados.</small>
   </div>
   <p id="bwMapaAviso" role="status"></p>
  </section>
  <section class="bwCard" id="bwEtapa3" hidden>
   <h3>3. Pré-visualização</h3>
   <p id="bwImpStatus" role="status"></p>
   <div id="bwImpResultado" hidden>
    <div class="bwStats">
     <div>Linhas lidas<b id="bwImpIdentificados">—</b></div><div>Prontos<b id="bwImpProntos">—</b></div>
     <div>Com erro<b id="bwImpErros">—</b></div><div>Serão exportados<b id="bwImpTotalExportar">—</b></div>
    </div>
    <p id="bwImpResumo"></p><p id="bwImpPublicaveis"></p><p id="bwImpAuto"></p>
    <section id="bwImpGaleria" hidden aria-labelledby="bwImpTituloFoto"><div class="bwCabFoto"><h3 id="bwImpTituloFoto"></h3><button type="button" class="bwImpLink" id="bwImpVoltarFotos">Fechar</button></div>
     <small id="bwImpSkuFoto"></small><input type="search" id="bwImpBuscaFoto" aria-label="Buscar foto pelo nome" placeholder="Buscar foto pelo nome" hidden>
     <div id="bwImpGrade"></div><div id="bwImpPagFotos"></div><button id="bwImpDesfazer" type="button" class="bwImpLink" hidden>Desfazer escolha</button>
    </section>
    <div id="bwImpConf"><table><thead><tr><th>SKU</th><th>Produto</th><th>Categoria</th><th>Preço</th><th>Estoque</th><th>Capa</th><th>Resultado</th></tr></thead><tbody id="bwImpRecusadas"></tbody></table></div>
    <div id="bwImpLimite"></div><p id="bwImpacto"></p>
   </div>
   <div id="bwImpFinal" role="status" hidden></div>
   <button type="button" id="bwImpExecutar" class="bwPrim" disabled>Exportar para o catálogo</button>
   <button type="button" id="bwImpNovo" class="bwSec" hidden>Nova importação</button>
  </section>
 </div>
 <section class="bwCard" id="bwVitrine" hidden>
  <h3>Catálogo do revendedor</h3>
  <p>Produtos da sua loja disponíveis aos revendedores.</p>
  <div class="bwCampos"><input type="search" id="bwBusca" aria-label="Buscar produto ou SKU" placeholder="Buscar produto ou SKU"><select id="bwCat" aria-label="Categoria"></select><label class="bwCheck"><input id="bwEsgotado" type="checkbox">Incluir esgotados</label></div>
  <p id="bwContagem" role="status"></p><div id="bwProdutos"></div><div id="bwPagVitrine"></div>
 </section>
</div>
`;
    instalarEtapas();
    el("bwImpBuscaFoto").oninput = function () { paginaGaleria = 0; desenharGaleria(); };
    el("bwImpVoltarFotos").onclick = fecharGaleria;
    el("bwImpDesfazer").onclick = function () { selecionarCapa(null); };
    el("bwImpResultado").onclick = function (e) {
      if (ocupado || lendoPlanilha || lendoFotos || !conf) return;
      var b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.capa) {
        abrirGaleria(conf.linhas.find(function (x) { return x.linha === Number(b.dataset.capa); }));
        if (linhaGaleria) el("bwImpGaleria").scrollIntoView({ block: "nearest" });
      } else if (b.dataset.foto) selecionarCapa(b.dataset.foto);
      else if (b.dataset.pag) {
        pagina += Number(b.dataset.pag); fecharGaleria(); desenharLinhas();
        el("bwImpConf").scrollTop = 0;
      } else if (b.dataset.gal) {
        paginaGaleria += Number(b.dataset.gal); desenharGaleria();
      }
    };
    el("bwImpFechar").onclick = fechar;
    d.oncancel = function (e) { e.preventDefault(); fechar(); };
    el("bwImpModelo").onclick = baixarModelo;
    el("bwImpEscolherArquivo").onclick = function () { el("bwImpPlanilha").click(); };
    el("bwImpEscolherBiblioteca").onclick = usarBiblioteca;
    el("bwImpEscolherZip").onclick = function () { el("bwImpFotos").click(); };
    el("bwImpExecutar").onclick = gravar;
    el("bwImpNovo").onclick = reiniciar;
    el("bwImpLimparTudo").onclick = function () {
      if (ocupado || lendoFotos || lendoPlanilha) return;
      reiniciar();
      el("bwAjuda").textContent="Seleção limpa. Escolha outro arquivo.";
      el("bwImpEscolherArquivo").focus();
    };
    el("bwImpLimparFotos").onclick = function () { return removerFotos(null); };
    el("bwImpSelecao").onclick = function (e) {
      if (ocupado || lendoPlanilha || lendoFotos) return;
      var b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.remover) return removerFotos(b.dataset.remover);
      if (b.dataset.selecao) { paginaSelecao += Number(b.dataset.selecao); mostrarSelecao(); }
    };
    el("bwImpPlanilha").onchange = function (e) { var f = e.target.files[0]; e.target.value = ""; escolherPlanilha(f); };
    el("bwImpFotos").onchange = function (e) { var lista = Array.from(e.target.files || []); e.target.value = ""; receberFotos(lista); };
  }

  function instalarMenu() {
    estilo();
    var alvos = document.querySelectorAll('[data-market="new"],[data-go="new"]');
    Array.prototype.forEach.call(alvos, function (btn) {
      if (btn.dataset.bwImpFeito) return;
      btn.dataset.bwImpFeito = "1";
      var wrap = document.createElement("div");
      wrap.innerHTML = '<section class="bwImpMenu" aria-label="Gerenciar produtos"><h3>Gerenciar produtos</h3><div class="bwImpLista">' +
        '<button type="button" class="bwImpItem bwImpPrincipal" data-imp="plan"><span class="bwImpBadge" aria-hidden="true">↓</span><span><b>Exportar para o catálogo</b><small>Adicionar ou atualizar produtos por arquivo</small></span></button>' +
        '<button type="button" class="bwImpItem" data-imp="new"><span class="bwImpBadge" aria-hidden="true">+</span><span><b>Cadastrar produto</b><small>Adicionar um produto individualmente</small></span></button>' +
        '<button type="button" class="bwImpItem" data-imp="prod"><span class="bwImpBadge" aria-hidden="true">▤</span><span><b>Meus produtos</b><small>Gerenciar preços e estoque</small></span></button>' +
        '</div><details class="bwImpMais"><summary>Mais opções</summary><button type="button" data-imp="pub">Disponibilizar produtos pendentes na vitrine</button></details></section>';
      var menu = wrap.firstChild;
      var produtos = Array.from(btn.parentNode.querySelectorAll('[data-go="1"]')).find(function(x){return x.textContent.trim()==="Meus produtos";});
      var acesso = menu.querySelector('[data-imp="prod"]');
      if (produtos) { produtos.hidden = true; produtos.style.display = "none"; acesso.onclick = function(){produtos.click();}; }
      else acesso.remove();
      btn.parentNode.insertBefore(menu, btn);
      btn.style.display = "none";
      menu.querySelector('[data-imp="plan"]').onclick = abrirImportador;
      menu.querySelector('[data-imp="pub"]').onclick = publicarTodos;
      menu.querySelector('[data-imp="new"]').onclick = function () {
        btn.style.display = "";
        btn.click();
        btn.style.display = "none";
      };
    });
  }

  function iniciar() {
    instalarMenu();
    var n = 0;
    (function ciclo() { instalarMenu(); if (++n < 60) setTimeout(ciclo, 500); })();
    if (window.MutationObserver) {
      new MutationObserver(function () { instalarMenu(); }).observe(document.body, { childList: true, subtree: true });
    }
  }

  window.BWImportar = { abrir: abrirImportador, publicar: publicarTodos, menu: instalarMenu };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", iniciar, { once: true });
  else iniciar();
})();
