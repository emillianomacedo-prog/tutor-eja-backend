require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const Groq = require('groq-sdk');
const nodemailer = require('nodemailer');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ limit: '15mb', extended: true }));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const geminiKeys = process.env.GEMINI_KEYS.split(',').map(k => k.trim());

const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD
  },
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 10000
});

// Envio de e-mail compatível com Render (prioriza API HTTPS 443: Brevo / Resend)
async function enviarEmailInstitucional({ para, nomePara, assunto, texto, html }) {
  const remetenteEmail = (process.env.EMAIL_FROM || process.env.GMAIL_USER || '').trim();
  const remetenteNome = 'Nova EJA SESI/PB';

  // 1. Brevo API (HTTPS porta 443 - funciona no Render Free com Gmail verificado)
  if (process.env.BREVO_API_KEY) {
    if (!remetenteEmail) {
      throw new Error('Configure GMAIL_USER ou EMAIL_FROM no Render como e-mail remetente.');
    }
    const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': process.env.BREVO_API_KEY.trim(),
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: remetenteNome, email: remetenteEmail },
        to: [{ email: para, name: nomePara || para }],
        subject: assunto,
        htmlContent: html,
        textContent: texto
      })
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || `Erro Brevo HTTP ${resp.status}`);
    }
    return { provider: 'brevo', messageId: data.messageId || 'enviado' };
  }

  // 2. Resend API (HTTPS porta 443)
  if (process.env.RESEND_API_KEY) {
    const fromResend = process.env.RESEND_FROM || 'Nova EJA SESI/PB <onboarding@resend.dev>';
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY.trim()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromResend,
        to: [para],
        subject: assunto,
        html,
        text: texto
      })
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || `Erro Resend HTTP ${resp.status}`);
    }
    return { provider: 'resend', messageId: data.id || 'enviado' };
  }

  // 3. Fallback SMTP (funciona fora do Render; no Render Free porta 465/587 é bloqueada)
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    try {
      const info = await transporter.sendMail({
        from: `"${remetenteNome}" <${process.env.GMAIL_USER}>`,
        to: para,
        subject: assunto,
        text: texto,
        html
      });
      return { provider: 'smtp', messageId: info.messageId };
    } catch (err) {
      if (err.code === 'ETIMEDOUT' || String(err.message).includes('timeout')) {
        throw new Error('O Render bloqueia portas SMTP (465/587). Adicione a variável BREVO_API_KEY (gratuita) no Render para enviar via HTTPS.');
      }
      throw err;
    }
  }

  throw new Error('Nenhum serviço de e-mail configurado (adicione BREVO_API_KEY no Render).');
}

const NOTA_MINIMA = 60;
const MAX_TENTATIVAS_ATIVIDADE = 2;
const MAX_TENTATIVAS_MURAL = 5;
const CONCLUSAO_ENVIADA = new Map();
const INTERVALO_CONCLUSAO_MS = 24 * 60 * 60 * 1000;

app.get('/', (req, res) => res.send('Backend do Tutor Nova EJA está rodando!'));

async function gerarRespostaIA(promptSistema, historico, mensagemAluno) {
  for (let i = 0; i < geminiKeys.length; i++) {
    try {
      const genAI = new GoogleGenerativeAI(geminiKeys[i]);
      const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
      const result = await model.generateContent([
        { text: promptSistema },
        ...historico.map(h => ({ text: `${h.remetente}: ${h.texto}` })),
        { text: `Aluno: ${mensagemAluno}` }
      ]);
      return result.response.text();
    } catch (error) { console.log(`⚠️ Chave Gemini ${i+1} falhou.`); }
  }
  try {
    const completion = await groq.chat.completions.create({
      messages: [
        { role: "system", content: promptSistema },
        ...historico.map(h => ({ role: h.remetente === 'aluno' ? 'user' : 'assistant', content: h.texto })),
        { role: "user", content: mensagemAluno || "Olá" }
      ],
      model: "openai/gpt-oss-20b",
    });
    return completion.choices[0]?.message?.content;
  } catch (error) { return "Puxa, nosso sistema está instável agora. Pode repetir sua pergunta?"; }
}

async function resolverAlunoId(idRecebido) {
  if (!idRecebido) return null;
  const { data: aluno } = await supabase.from('alunos').select('id').eq('id', idRecebido).maybeSingle();
  if (aluno) return aluno.id;
  const { data: matricula } = await supabase.from('matriculas_estudos').select('aluno_id').eq('id', idRecebido).maybeSingle();
  if (matricula) return matricula.aluno_id;
  return null;
}

async function gerarEmbeddingRAG(texto) {
  for (let i = 0; i < geminiKeys.length; i++) {
    try {
      const genAI = new GoogleGenerativeAI(geminiKeys[i]);
      const model = genAI.getGenerativeModel({ model: "gemini-embedding-001" });
      const result = await model.embedContent(texto);
      return result.embedding.values;
    } catch (error) { console.log(`⚠️ Embedding chave ${i+1} falhou.`); }
  }
  throw new Error('Nenhuma chave Gemini funcionou para embedding');
}

async function buscarChunksRelevantes({ competencia, segmento, textoConsulta, limite = 5 }) {
  if (!competencia || !segmento) return [];
  const { data: habilidades, error: errHab } = await supabase.from('catalogo_habilidades').select('habilidade_codigo').eq('competencia', competencia).eq('segmento', segmento);
  if (errHab || !habilidades || habilidades.length === 0) return [];
  let embeddingConsulta;
  try { embeddingConsulta = await gerarEmbeddingRAG(textoConsulta); } catch (err) { return []; }
  const todos = [];
  for (const h of habilidades) {
    try {
      const { data: chunks, error } = await supabase.rpc('match_chunks', { query_embedding: embeddingConsulta, filter_habilidade: h.habilidade_codigo, filter_segmento: segmento, match_count: limite });
      if (!error && chunks) todos.push(...chunks);
    } catch (e) { }
  }
  const vistos = new Set();
  const unicos = [];
  for (const c of todos) {
    const chave = c.id != null ? String(c.id) : JSON.stringify(c).slice(0, 80);
    if (!vistos.has(chave)) { vistos.add(chave); unicos.push(c); }
  }
  unicos.sort((a, b) => (b.similarity || 0) - (a.similarity || 0));
  return unicos.slice(0, limite).map(c => ({ id: c.id, habilidade_codigo: c.habilidade_codigo, area: c.area, conteudo: c.conteudo, score: c.similarity }));
}

function formatarChunksParaPrompt(chunks) {
  if (!chunks || chunks.length === 0) return '(Nenhum conteúdo do livro encontrado para esta consulta.)';
  return chunks.map((c, i) => `--- Trecho ${i + 1} (habilidade ${c.habilidade_codigo}, área ${c.area}) ---\n${c.conteudo}`).join('\n\n');
}

async function chamarIAComJSON(prompt) {
  for (let i = 0; i < geminiKeys.length; i++) {
    try {
      const genAI = new GoogleGenerativeAI(geminiKeys[i]);
      const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash", generationConfig: { responseMimeType: "application/json", temperature: 0.4 } });
      const result = await model.generateContent([{ text: prompt }]);
      return result.response.text();
    } catch (error) { console.log(`⚠️ IA JSON chave ${i+1} falhou.`); }
  }
  try {
    const completion = await groq.chat.completions.create({ messages: [{ role: "user", content: prompt }], model: "openai/gpt-oss-20b", response_format: { type: "json_object" }, temperature: 0.4 });
    return completion.choices[0]?.message?.content;
  } catch (error) { throw new Error('Nenhum provedor de IA disponível'); }
}

function parseJSONSeguro(raw) {
  try { return JSON.parse(raw); }
  catch {
    const match = String(raw || '').match(/\{[\s\S]*\}/);
    if (!match) throw new Error('IA não retornou JSON válido');
    return JSON.parse(match[0]);
  }
}

async function mediarMuralIA({ mural, textoAluno, competencia, segmento }) {
  const chunks = await buscarChunksRelevantes({ competencia, segmento, textoConsulta: `${mural.texto_base}\n\n${textoAluno}`, limite: 5 });
  const contexto = formatarChunksParaPrompt(chunks);
  const prompt = `Você é o Tutor IA. O aluno CONSTRÓI posicionamento. NÃO dê nota. Mediação. Competência: ${competencia}. Texto-base: ${mural.texto_base}. RAG: ${contexto}. Texto: """${textoAluno}""". Responda JSON: {"feedback": "<texto>", "perguntas": ["p1"], "pronto_para_avaliar": <bool>}`;
  const raw = await chamarIAComJSON(prompt);
  return parseJSONSeguro(raw);
}

async function avaliarMuralIA({ mural, textoAluno, competencia, segmento }) {
  const chunks = await buscarChunksRelevantes({ competencia, segmento, textoConsulta: `${mural.texto_base}\n\n${textoAluno}`, limite: 5 });
  const contexto = formatarChunksParaPrompt(chunks);
  const prompt = `Você é o Tutor IA. Avalie posicionamento. Nota 0-100. Mínima ${NOTA_MINIMA}. Competência: ${competencia}. Texto-base: ${mural.texto_base}. RAG: ${contexto}. Texto: """${textoAluno}""". Responda JSON: {"nota": <0-100>, "feedback": "<texto>", "pontos_fortes": [], "pontos_a_melhorar": []}`;
  const raw = await chamarIAComJSON(prompt);
  const parsed = parseJSONSeguro(raw);
  return { ...parsed, status_sugerido: parsed.nota >= NOTA_MINIMA ? 'FINALIZADA' : 'REFAZER', corrigido_por: 'ia' };
}

async function verificarConclusao(aluno_id) {
  try {
    const { data, error } = await supabase.rpc('verificar_aproveitamento', { p_aluno_id: aluno_id });
    if (error || !data || data.length === 0) return { apto: false };
    const apto = data.every(c => c.apto_certificacao);
    if (!apto) return { apto: false };
    const ultimo = CONCLUSAO_ENVIADA.get(aluno_id);
    if (ultimo && Date.now() - ultimo < INTERVALO_CONCLUSAO_MS) return { apto: true, notificado: false };
    const { data: matricula } = await supabase.from('matriculas_estudos').select('id').eq('aluno_id', aluno_id).eq('status', 'ativa').maybeSingle();
    if (!matricula) return { apto: true, notificado: false, erro: 'sem matrícula ativa' };
    await supabase.from('alertas_coordenacao').insert({ matricula_id: matricula.id, tipo: 'apto_certificacao', mensagem_original: 'Aluno atingiu nota mínima em todas as competências.', status: 'pendente' });
    CONCLUSAO_ENVIADA.set(aluno_id, Date.now());
    return { apto: true, notificado: true };
  } catch (err) { return { apto: false, erro: err.message }; }
}

// =====================================================================
// ROTAS DO ALUNO E LOGIN
// =====================================================================

app.post('/api/login', async (req, res) => {
  const { cpf, senha } = req.body;
  try {
    const { data: aluno } = await supabase.from('alunos').select('id, nome_completo, senha').eq('cpf', cpf).single();
    if (!aluno) return res.status(404).json({ erro: "CPF não encontrado." });
    if (!aluno.senha) {
      const hash = await bcrypt.hash(senha, 10);
      await supabase.from('alunos').update({ senha: hash }).eq('id', aluno.id);
    } else {
      const senhaCorreta = await bcrypt.compare(senha, aluno.senha);
      if (!senhaCorreta) return res.status(401).json({ erro: "Senha incorreta." });
    }
    const { data: matricula } = await supabase.from('matriculas_estudos').select('id, segmento, turma').eq('aluno_id', aluno.id).eq('status', 'ativa').single();
    if (!matricula) return res.status(404).json({ erro: "Nenhuma matrícula ativa." });
    return res.json({ aluno: { aluno_id: aluno.id, nome: aluno.nome_completo, matricula_id: matricula.id, segmento: matricula.segmento, turma: matricula.turma } });
  } catch (e) { return res.status(500).json({ erro: "Erro interno." }); }
});

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const { data: coord, error } = await supabase
      .from('coordenadores')
      .select('id, nome, email, senha, papel, area')
      .eq('email', email)
      .maybeSingle();

    if (error || !coord) return res.status(401).json({ erro: "E-mail não cadastrado." });

    let senhaValida = false;
    if (coord.senha && coord.senha.startsWith('$2')) {
      senhaValida = await bcrypt.compare(password, coord.senha);
    }
    if (!senhaValida) {
      if (coord.senha === password) senhaValida = true;
      }

    if (!senhaValida) return res.status(401).json({ erro: "Senha incorreta." });

    const fakeToken = `prof_${coord.id}_${Date.now()}`;
    return res.json({
      mensagem: "Login realizado",
      token: fakeToken,
      nome: coord.nome,
      papel: coord.papel,
      area: coord.area,
      coord_id: coord.id
    });
  } catch (error) {
    return res.status(500).json({ erro: "Erro interno." });
  }
});

function verificarToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer prof_')) {
    return res.status(401).json({ erro: 'Token inválido ou ausente.' });
  }
  const token = authHeader.split(' ')[1];
  const partes = token.split('_');
  if (partes.length < 3 || !partes[1]) {
    return res.status(401).json({ erro: 'Token malformado.' });
  }
  next();
}

app.get('/api/admin/meu-perfil', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];

    const { data: usuario, error } = await supabase
      .from('coordenadores')
      .select('*')
      .eq('id', coordId)
      .single();

    if (error || !usuario) {
      return res.status(404).json({ erro: 'Usuário não encontrado.' });
    }

    return res.json({
      id: usuario.id,
      nome: usuario.nome,
      email: usuario.email || usuario.email_institucional || usuario.login || ''
    });
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao carregar perfil.' });
  }
});

app.put('/api/admin/alterar-senha', verificarToken, async (req, res) => {
  const { senha_atual, nova_senha } = req.body;

  if (!senha_atual || !nova_senha) {
    return res.status(400).json({ erro: 'Informe a senha atual e a nova senha.' });
  }

  if (nova_senha.trim().length < 4) {
    return res.status(400).json({ erro: 'A nova senha deve ter pelo menos 4 caracteres.' });
  }

  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];

    const { data: usuario, error: errBusca } = await supabase
      .from('coordenadores')
      .select('id, nome, senha')
      .eq('id', coordId)
      .single();

    if (errBusca || !usuario) {
      return res.status(404).json({ erro: 'Usuário não encontrado.' });
    }

    let senhaAtualValida = false;
    if (usuario.senha && usuario.senha.startsWith('$2')) {
      senhaAtualValida = await bcrypt.compare(senha_atual, usuario.senha);
    }
    if (!senhaAtualValida) {
      if (usuario.senha === senha_atual) senhaAtualValida = true;
    }

    if (!senhaAtualValida) {
      return res.status(401).json({ erro: 'A senha atual está incorreta.' });
    }

    const novaSenhaHash = await bcrypt.hash(nova_senha.trim(), 10);

    const { data: atualizado, error: errUpdate } = await supabase
      .from('coordenadores')
      .update({ senha: novaSenhaHash })
      .eq('id', coordId)
      .select('id');

    if (errUpdate) throw new Error(errUpdate.message);
    if (!atualizado || atualizado.length === 0) {
      return res.status(403).json({ erro: 'Não foi possível atualizar o registro no banco.' });
    }

    return res.json({ mensagem: 'Senha alterada com sucesso!' });
  } catch (err) {
    console.error('Erro ao alterar senha:', err);
    return res.status(500).json({ erro: 'Erro ao alterar senha: ' + err.message });
  }
});

// =====================================================================
// VARREDURA COMPLETA E PROGRESSO RETROATIVO DOS ALUNOS
// =====================================================================
app.get('/api/admin/alunos/progresso', verificarToken, async (req, res) => {
  try {
    const normSeg = (s) => {
      const t = String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '');
      if (t.includes('medio') || t === 'em') return 'medio';
      if (t.includes('fundamental') || t === 'ef') return 'fundamental';
      return t;
    };

    const [
      { data: matriculas, error: errMat },
      { data: catalogo },
      { data: todasAtividades },
      { data: dispensadas },
      { data: muraisAtivos },
      { data: postagensMurais },
      { data: oficinasPresenciais },
      { data: respostasAtividades, error: errResp }
    ] = await Promise.all([
      supabase.from('matriculas_estudos').select('id, aluno_id, segmento, status').limit(10000),
      supabase.from('habilidades_catalogo').select('*').limit(10000),
      supabase.from('atividades').select('id, habilidade_codigo, competencia, area, segmento').limit(10000),
      supabase.from('habilidades_dispensadas').select('matricula_id, habilidade_codigo').limit(10000),
      supabase.from('murais').select('id, segmento, area').eq('ativo', true).limit(10000),
      supabase.from('postagens_murais').select('aluno_id, mural_id, status, nota_ia').limit(10000),
      supabase.from('oficinas_presenciais').select('aluno_id, matricula_id, competencia, nota').limit(10000),
      supabase
        .from('respostas_atividades')
        .select(`
          id, aluno_id, atividade_id, status, nota, tentativas,
          atividades ( id, tipo, competencia, area, habilidade_codigo, segmento )
        `)
        .limit(20000)
    ]);

    if (errMat) throw errMat;
    if (errResp) throw errResp;

    const dispPorMat = {};
    (dispensadas || []).forEach(d => {
      const k = String(d.matricula_id);
      if (!dispPorMat[k]) dispPorMat[k] = new Set();
      dispPorMat[k].add(String(d.habilidade_codigo).trim());
    });

    const habsFeitasPorAluno = {};
    const ativIdsFeitosPorAluno = {};

    (respostasAtividades || []).forEach(item => {
      let statusFinal = String(item.status || '').toUpperCase();
      if (item.atividades?.tipo === 'objetiva' && Number(item.tentativas) >= 2 && Number(item.nota) === 0) {
        statusFinal = 'FINALIZADA';
      }

      const temNota = item.nota !== null && item.nota !== undefined;
      const concluida =
        statusFinal === 'FINALIZADA' ||
        statusFinal === 'CORRIGIDA' ||
        statusFinal === 'AGUARDANDO_CORRECAO' ||
        temNota;

      if (!concluida || !item.aluno_id) return;

      const alunoKey = String(item.aluno_id);

      const ativId = item.atividade_id || item.atividades?.id;
      if (ativId) {
        if (!ativIdsFeitosPorAluno[alunoKey]) ativIdsFeitosPorAluno[alunoKey] = new Set();
        ativIdsFeitosPorAluno[alunoKey].add(String(ativId));
      }

      const cod = item.atividades?.habilidade_codigo;
      if (cod) {
        if (!habsFeitasPorAluno[alunoKey]) habsFeitasPorAluno[alunoKey] = new Set();
        habsFeitasPorAluno[alunoKey].add(String(cod).trim());
      }
    });

    const muraisFeitosPorAluno = {};
    (postagensMurais || []).forEach(p => {
      const st = String(p.status || '').toUpperCase();
      if (st === 'FINALIZADA' || (p.nota_ia !== null && p.nota_ia !== undefined)) {
        const k = String(p.aluno_id);
        if (!muraisFeitosPorAluno[k]) muraisFeitosPorAluno[k] = new Set();
        muraisFeitosPorAluno[k].add(String(p.mural_id));
      }
    });

    const oficinasPorChave = {};
    (oficinasPresenciais || []).forEach(o => {
      [o.matricula_id, o.aluno_id].filter(Boolean).forEach(id => {
        const k = String(id);
        oficinasPorChave[k] = (oficinasPorChave[k] || 0) + 1;
      });
    });

    const resultado = {};

    (matriculas || []).forEach(mat => {
      const matId = String(mat.id);
      const alunoId = String(mat.aluno_id);
      const segNorm = normSeg(mat.segmento);
      const setDisp = dispPorMat[matId] || new Set();

      const habsCatSeg = (catalogo || []).filter(c => normSeg(c.segmento || c.etapa) === segNorm);
      const codigosUnicosCat = [...new Set(
        habsCatSeg
          .map(c => String(c.habilidade_codigo || c.codigo || '').trim())
          .filter(Boolean)
      )].filter(cod => !setDisp.has(cod));

      let totalItensAtiv = 0;
      let concluidosItensAtiv = 0;

      if (codigosUnicosCat.length > 0) {
        const setObrig = new Set(codigosUnicosCat);
        const setFeitas = habsFeitasPorAluno[alunoId] || new Set();
        totalItensAtiv = setObrig.size;
        concluidosItensAtiv = [...setFeitas].filter(cod => setObrig.has(cod)).length;
      } else {
        const ativsSeg = (todasAtividades || []).filter(a => {
          if (normSeg(a.segmento) !== segNorm) return false;
          if (a.habilidade_codigo && setDisp.has(String(a.habilidade_codigo).trim())) return false;
          return true;
        });
        const setAtivObrig = new Set(ativsSeg.map(a => String(a.id)));
        const setAtivFeitas = ativIdsFeitosPorAluno[alunoId] || new Set();
        totalItensAtiv = setAtivObrig.size;
        concluidosItensAtiv = [...setAtivFeitas].filter(id => setAtivObrig.has(id)).length;
      }

      const muraisObrig = (muraisAtivos || []).filter(m => !m.segmento || normSeg(m.segmento) === segNorm);
      const setMuraisObrig = new Set(muraisObrig.map(m => String(m.id)));
      const muraisConcluidos = [...(muraisFeitosPorAluno[alunoId] || [])].filter(id => setMuraisObrig.has(id)).length;

      const oficinasFeitas = oficinasPorChave[matId] || oficinasPorChave[alunoId] || 0;

      const totalObrigatorio = totalItensAtiv + muraisObrig.length;
      const totalConcluido = concluidosItensAtiv + muraisConcluidos;

      const percentual = totalObrigatorio > 0
        ? Math.min(100, Math.round((totalConcluido / totalObrigatorio) * 100))
        : 0;

      const partes = [];
      if (totalItensAtiv > 0) partes.push(`Atividades: ${concluidosItensAtiv}/${totalItensAtiv}`);
      if (muraisObrig.length > 0) partes.push(`Murais: ${muraisConcluidos}/${muraisObrig.length}`);
      if (oficinasFeitas > 0) partes.push(`Oficinas: ${oficinasFeitas}`);

      const info = {
        percentual,
        concluido: totalConcluido,
        total: totalObrigatorio,
        detalhe: partes.length > 0 ? partes.join(' · ') : 'Nenhuma atividade registrada ainda'
      };

      resultado[matId] = info;
      resultado[alunoId] = info;
    });

    return res.json(resultado);
  } catch (err) {
    console.error('[admin/alunos/progresso GET]', err);
    return res.status(500).json({ erro: 'Erro ao varrer progresso dos alunos' });
  }
});

// =====================================================================
// ATIVIDADES
// =====================================================================

app.get('/api/atividades', async (req, res) => {
  const { competencia, area, aluno_id } = req.query;
  if (!competencia || !area || !aluno_id) return res.status(400).json({ erro: 'Dados incompletos' });
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    if (!alunoIdReal) return res.status(404).json({ erro: 'Aluno não encontrado' });

    const { data: matricula } = await supabase
      .from('matriculas_estudos')
      .select('id, segmento')
      .eq('aluno_id', alunoIdReal)
      .eq('status', 'ativa')
      .maybeSingle();

    const normHab = (comp, cod) => {
      const c = String(cod || '').trim().toUpperCase();
      const matchH = c.match(/H\d+/);
      if (matchH) return matchH[0]; // extrai "H1" tanto de "C1H1" quanto de "H1"
      return c;
    };

    const habilidadesDispensadas = new Set();
    if (matricula) {
      const { data: dispensadas } = await supabase
        .from('habilidades_dispensadas')
        .select('habilidade_codigo, area')
        .eq('matricula_id', matricula.id);
      if (dispensadas) {
        dispensadas.forEach(h => {
          const areaDisp = String(h.area || '').trim().toLowerCase();
          const codBruto = String(h.habilidade_codigo || '').trim().toUpperCase();
          const codH = normHab('', codBruto);
          if (areaDisp && codBruto) habilidadesDispensadas.add(`${areaDisp}_${codBruto}`);
          if (areaDisp && codH) habilidadesDispensadas.add(`${areaDisp}_${codH}`);
        });
      }
    }

    const compNorm = String(competencia).trim().toUpperCase();
    const areaNorm = String(area).trim().toLowerCase();

    const { data: atividadesBrutas, error } = await supabase
      .from('atividades')
      .select('id, competencia, habilidade_codigo, area, segmento, tipo, enunciado, alternativas, imagem_url, pontuacao_max, ativa')
      .eq('area', area);

    if (error) throw error;
    if (!atividadesBrutas || atividadesBrutas.length === 0) return res.json({ atividades: [] });

    const atividadesPermitidas = atividadesBrutas.filter(a => {
      if (a.ativa === false) return false;
      if (String(a.competencia || '').trim().toUpperCase() !== compNorm) return false;
      if (matricula?.segmento && a.segmento && String(a.segmento).toLowerCase() !== String(matricula.segmento).toLowerCase()) {
        return false;
      }
      const codBruto = String(a.habilidade_codigo || '').trim().toUpperCase();
      const codH = normHab(compNorm, codBruto);
      if (
        (codBruto && habilidadesDispensadas.has(`${areaNorm}_${codBruto}`)) ||
        (codH && habilidadesDispensadas.has(`${areaNorm}_${codH}`))
      ) {
        return false;
      }
      return true;
    });

    atividadesPermitidas.sort((a, b) => (a.habilidade_codigo || '').localeCompare(b.habilidade_codigo || '', undefined, { numeric: true }));

    if (atividadesPermitidas.length === 0) return res.json({ atividades: [] });
    const ids = atividadesPermitidas.map(a => a.id);
    const { data: respostas } = await supabase
      .from('respostas_atividades')
      .select('atividade_id, resposta, status, nota, tentativas, feedback, arquivo_url')
      .eq('aluno_id', alunoIdReal)
      .in('atividade_id', ids);

    const mapa = Object.fromEntries((respostas || []).map(r => [r.atividade_id, r]));
    const atividadesTratadas = atividadesPermitidas.map(a => {
      let alternativasTratadas = [];
      if (a.alternativas) {
        try {
          let alt = typeof a.alternativas === 'string' ? JSON.parse(a.alternativas) : a.alternativas;
          if (Array.isArray(alt) && alt.length > 0 && typeof alt[0] === 'object') { alternativasTratadas = alt; } 
          else if (Array.isArray(alt)) { alternativasTratadas = alt.map((txt, index) => ({ letra: String.fromCharCode(97 + index), texto: txt })); }
        } catch (e) { }
      }
      const respAluno = mapa[a.id];
      let statusAtual = respAluno?.status || 'INICIAR';
      if (a.tipo === 'objetiva' && Number(respAluno?.tentativas) >= 2 && Number(respAluno?.nota) === 0) {
        statusAtual = 'FINALIZADA';
      }
      return {
        ...a,
        alternativas: alternativasTratadas,
        status: statusAtual,
        nota: respAluno?.nota ?? null,
        tentativas: respAluno?.tentativas || 0,
        feedback: respAluno?.feedback || null,
        arquivo_url: respAluno?.arquivo_url || null,
        resposta_aluno: respAluno?.resposta || null
      };
    });
    return res.json({ atividades: atividadesTratadas });
  } catch (err) { return res.status(500).json({ erro: 'Erro ao listar', detalhe: err.message }); }
});

app.get('/api/admin/minhas-atividades', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase.from('coordenadores').select('area, papel').eq('id', coordId).single();
    let query = supabase.from('atividades').select('*').order('created_at', { ascending: false });
    if (coord && coord.papel === 'professor' && coord.area) {
      query = query.eq('area', coord.area);
    }
    const { data, error } = await query;
    if (error) throw error;
    return res.json(data);
  } catch (err) { return res.status(500).json({ erro: 'Erro ao listar atividades' }); }
});

app.get('/api/admin/atividade/:id', verificarToken, async (req, res) => {
  try {
    const { data, error } = await supabase.from('atividades').select('*').eq('id', req.params.id).single();
    if (error) throw error;
    return res.json(data);
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.post('/api/atividades/:id/iniciar', async (req, res) => {
  const { aluno_id } = req.body;
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const { data, error } = await supabase.from('respostas_atividades').upsert({ atividade_id: req.params.id, aluno_id: alunoIdReal, status: 'EM_ANDAMENTO' }, { onConflict: 'atividade_id,aluno_id', ignoreDuplicates: false }).select().single();
    if (error) throw error;
    return res.json({ resposta: data });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.patch('/api/atividades/:id/rascunho', async (req, res) => {
  const { aluno_id, rascunho } = req.body;
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const { data, error } = await supabase.from('respostas_atividades').update({ rascunho }).eq('atividade_id', req.params.id).eq('aluno_id', alunoIdReal).select().single();
    if (error) throw error;
    return res.json({ resposta: data });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.post('/api/atividades/:id/responder', async (req, res) => {
  const { aluno_id, resposta, segmento, matricula_id, arquivo_url } = req.body;
  if (!aluno_id || (!resposta && !arquivo_url)) return res.status(400).json({ erro: 'Dados incompletos' });
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const { data: atividade, error: errAtiv } = await supabase.from('atividades').select('*').eq('id', req.params.id).single();
    if (errAtiv || !atividade) return res.status(404).json({ erro: 'Atividade não encontrada' });
    const { data: atual } = await supabase.from('respostas_atividades').select('tentativas, status').eq('atividade_id', req.params.id).eq('aluno_id', alunoIdReal).maybeSingle();
    if (atual?.status === 'FINALIZADA' || atual?.status === 'AGUARDANDO_CORRECAO') {
        return res.status(400).json({ erro: 'Atividade já finalizada ou em correção.' });
    }
    const tentativas = (atual?.tentativas || 0) + 1;
    let nota = null, statusSugerido = 'AGUARDANDO_CORRECAO', feedback = 'Sua resposta foi enviada! O professor avaliará em breve.', corrigido_por = null;
    if (atividade.tipo === 'objetiva') {
      if (tentativas > 2) return res.status(400).json({ erro: 'Você já esgotou as tentativas para esta questão.' });
      const acertou = String(resposta).trim().toLowerCase() === String(atividade.gabarito || '').trim().toLowerCase();
      nota = acertou ? 100 : 0;
      corrigido_por = 'gabarito';
      if (acertou) {
        statusSugerido = 'FINALIZADA';
        feedback = 'Resposta correta! Muito bem.';
      } else {
        if (tentativas >= 2) { statusSugerido = 'FINALIZADA'; feedback = 'Resposta incorreta. Você esgotou suas 2 tentativas e a nota final é 0.'; }
        else { statusSugerido = 'REFAZER'; feedback = 'Resposta incorreta. Você tem mais 1 tentativa.'; }
      }
    }
    const { data, error } = await supabase.from('respostas_atividades').upsert({
      atividade_id: req.params.id, aluno_id: alunoIdReal, resposta: resposta ? resposta.trim() : '', arquivo_url: arquivo_url || null, rascunho: null, nota, feedback, status: statusSugerido, tentativas, corrigido_por, corrigido_em: corrigido_por ? new Date().toISOString() : null, submetido_em: new Date().toISOString()
    }, { onConflict: 'atividade_id,aluno_id', ignoreDuplicates: false }).select().single();
    if (error) throw error;
    if (statusSugerido === 'AGUARDANDO_CORRECAO' && matricula_id) {
      try {
        await supabase.from('alertas_coordenacao').insert({ matricula_id, tipo: 'correcao_pendente', mensagem_original: `Nova resposta subjetiva aguardando correção.`, status: 'pendente' });
      } catch (errAlerta) { console.warn("Aviso: falha ao criar alerta:", errAlerta.message); }
    }
    return res.json({ resposta: data });
  } catch (err) { 
    console.error("🚨 ERRO AO RESPONDER ATIVIDADE:", err.message, err.details || ''); 
    return res.status(500).json({ erro: 'Erro ao salvar resposta', detalhe: err.message }); 
  }
});

app.post('/api/atividades', verificarToken, async (req, res) => {
  const { competencia, habilidade_codigo, area, segmento, tipo, enunciado, imagem_url, alternativas, gabarito, rubrica_ia } = req.body;
  if (!competencia || !habilidade_codigo || !area || !segmento || !tipo || !enunciado) return res.status(400).json({ erro: 'Campos obrigatórios' });
  if (tipo === 'objetiva' && (!alternativas || !gabarito)) return res.status(400).json({ erro: 'Objetiva exige alternativas' });
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data, error } = await supabase.from('atividades').insert({ 
      competencia, habilidade_codigo, area, segmento, tipo, enunciado, imagem_url: imagem_url || null, alternativas: alternativas || null, gabarito: gabarito || null, rubrica_ia: rubrica_ia || null, professor_id: coordId 
    }).select().single();
    if (error) throw error;
    return res.status(201).json({ atividade: data });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.put('/api/atividades/:id', verificarToken, async (req, res) => {
  const { competencia, habilidade_codigo, area, segmento, tipo, enunciado, imagem_url, alternativas, gabarito, rubrica_ia } = req.body;
  try {
    const { data, error } = await supabase.from('atividades').update({ 
      competencia, habilidade_codigo, area, segmento, tipo, enunciado, imagem_url: imagem_url || null, alternativas: alternativas || null, gabarito: gabarito || null, rubrica_ia: rubrica_ia || null 
    }).eq('id', req.params.id).select().single();
    if (error) throw error;
    return res.json({ atividade: data });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.delete('/api/admin/atividades/:id', verificarToken, async (req, res) => {
  try {
    const { error } = await supabase.from('atividades').delete().eq('id', req.params.id);
    if (error) throw error;
    return res.json({ mensagem: 'Excluída' });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

// =====================================================================
// ROTAS DO PAINEL DO PROFESSOR (CORREÇÕES)
// =====================================================================
// Rota sob demanda para carregar anexo pesado apenas quando o professor abrir
app.get('/api/admin/resposta-arquivo/:resposta_id', verificarToken, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('respostas_atividades')
      .select('arquivo_url')
      .eq('id', req.params.resposta_id)
      .single();
    if (error || !data?.arquivo_url) return res.status(404).json({ erro: 'Arquivo não encontrado.' });
    let link = data.arquivo_url;
    if (!link.startsWith('http') && !link.startsWith('data:')) {
      link = `data:application/pdf;base64,${link}`;
    }
    return res.json({ arquivo_url: link });
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao carregar anexo.' });
  }
});

app.get('/api/admin/correcoes-pendentes', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase
      .from('coordenadores')
      .select('area, papel')
      .eq('id', coordId)
      .maybeSingle();

    const norm = (s) => String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();

    const areaProf = (coord && coord.papel === 'professor' && coord.area) ? norm(coord.area) : '';

    // 1. Busca primeiro apenas as atividades (leve e rápido)
    const { data: todasAtiv, error: errAtiv } = await supabase
      .from('atividades')
      .select('id, enunciado, habilidade_codigo, area');
    if (errAtiv) throw errAtiv;

    const ativFiltradas = (todasAtiv || []).filter(a => !areaProf || norm(a.area) === areaProf);
    if (ativFiltradas.length === 0) return res.json([]);

    const ativIds = ativFiltradas.map(a => a.id);
    const mapAtiv = Object.fromEntries(ativFiltradas.map(a => [String(a.id), a]));

    // 2. Busca respostas pendentes APENAS dessas atividades e SEM o campo pesado arquivo_url
    const { data: respostas, error: errResp } = await supabase
      .from('respostas_atividades')
      .select('id, aluno_id, atividade_id, resposta')
      .eq('status', 'AGUARDANDO_CORRECAO')
      .in('atividade_id', ativIds)
      .limit(200);

    if (errResp) throw errResp;
    if (!respostas || respostas.length === 0) return res.json([]);

    const alunoIds = [...new Set(respostas.map(r => r.aluno_id).filter(Boolean))];

    const [{ data: alunos }, { data: matriculas }] = await Promise.all([
      alunoIds.length
        ? supabase.from('alunos').select('id, nome_completo, cpf, laudo').in('id', alunoIds)
        : { data: [] },
      alunoIds.length
        ? supabase.from('matriculas_estudos').select('aluno_id, turma, segmento, status').in('aluno_id', alunoIds)
        : { data: [] }
    ]);

    const mapAluno = Object.fromEntries((alunos || []).map(al => [String(al.id), al]));
    const mapMat = {};
    (matriculas || []).forEach(m => {
      const k = String(m.aluno_id);
      if (!mapMat[k] || m.status === 'ativa') mapMat[k] = m;
    });

    const formatado = respostas.map(d => {
      const ativ = mapAtiv[String(d.atividade_id)] || {};
      const aluno = mapAluno[String(d.aluno_id)] || {};
      const matriculaInfo = mapMat[String(d.aluno_id)] || {};
      return {
        resposta_id: d.id,
        resposta: d.resposta,
        arquivo_url: null,
        enunciado: ativ.enunciado || 'Enunciado não encontrado',
        habilidade: ativ.habilidade_codigo || '',
        aluno_nome: aluno.nome_completo || 'Aluno não identificado',
        aluno_cpf: aluno.cpf || '',
        aluno_laudo: aluno.laudo || null,
        turma: matriculaInfo.turma || 'N/I',
        segmento: matriculaInfo.segmento || 'N/I'
      };
    });
    return res.json(formatado);
  } catch (error) {
    console.error('[correcoes-pendentes GET]', error);
    return res.status(500).json({ erro: 'Erro ao carregar correções pendentes', detalhe: error.message });
  }
});

app.post('/api/admin/corrigir-atividade/:resposta_id', verificarToken, async (req, res) => {
  const { resposta_id } = req.params;
  const { nota, feedback } = req.body;
  const notaNum = Number(nota);

  if (Number.isNaN(notaNum) || notaNum < 0 || notaNum > 100) {
    return res.status(400).json({ erro: 'Nota inválida (informe um valor entre 0 e 100).' });
  }

  try {
    const status = notaNum >= 60 ? 'FINALIZADA' : 'REFAZER';
    const { data, error } = await supabase
      .from('respostas_atividades')
      .update({
        nota: notaNum,
        feedback: feedback || '',
        status,
        corrigido_por: 'professor',
        corrigido_em: new Date().toISOString()
      })
      .eq('id', resposta_id)
      .select()
      .single();
    if (error) throw error;
return res.json({ mensagem: 'Corrigida!', resposta: data });
  } catch (error) {
    console.error('[corrigir-atividade POST]', error);
    return res.status(500).json({ erro: 'Erro ao salvar correção.', detalhe: error.message });
  }
});

// =====================================================================
// OUTRAS ROTAS DO ALUNO (LIVROS, COMPETÊNCIAS E PROGRESSO)
// =====================================================================

app.get('/api/aluno/:matricula_id/habilidades', async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const { data: matricula } = await supabase.from('matriculas_estudos').select('segmento').eq('id', matricula_id).single();
    if (!matricula) return res.status(404).json({ erro: "Matrícula não encontrada" });
    const { data: dispensadas } = await supabase.from('habilidades_dispensadas').select('habilidade_codigo, area').eq('matricula_id', matricula_id);
    const dispensadasSet = new Set((dispensadas || []).map(d => `${d.area}_${d.habilidade_codigo}`));
    const { data: catalogo, error: errCat } = await supabase.from('catalogo_habilidades').select('habilidade_codigo, area, competencia, descricao').eq('segmento', matricula.segmento);
    if (errCat) throw errCat;
    const { data: habsAluno } = await supabase.from('habilidades_a_desenvolver').select('habilidade_codigo, status').eq('matricula_id', matricula_id);
    const statusMap = Object.fromEntries((habsAluno || []).map(h => [h.habilidade_codigo, h.status]));
    const catalogoFiltrado = catalogo
      .filter(h => !dispensadasSet.has(`${h.area}_${h.habilidade_codigo}`))
      .map(h => ({ ...h, status: statusMap[h.habilidade_codigo] || 'pendente' }));
    catalogoFiltrado.sort((a, b) => {
      if (a.area !== b.area) return a.area.localeCompare(b.area);
      if (a.competencia !== b.competencia) return a.competencia.localeCompare(b.competencia);
      return a.habilidade_codigo.localeCompare(b.habilidade_codigo, undefined, { numeric: true });
    });
    return res.json(catalogoFiltrado);
  } catch (err) { return res.status(500).json({ erro: "Erro interno" }); }
});

// Lista TODAS as competências da matriz oficial do segmento, excluindo APENAS
// o que está registrado em habilidades_dispensadas (nunca oculta concluídas).
app.get('/api/aluno/:matricula_id/competencias-pendentes', async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const { data: matricula } = await supabase
      .from('matriculas_estudos')
      .select('segmento')
      .eq('id', matricula_id)
      .single();
    if (!matricula) return res.status(404).json({ erro: "Matrícula não encontrada" });

    const [{ data: catalogo }, { data: dispensadas }] = await Promise.all([
      supabase
        .from('catalogo_habilidades')
        .select('habilidade_codigo, area, competencia')
        .eq('segmento', matricula.segmento),
      supabase
        .from('habilidades_dispensadas')
        .select('habilidade_codigo, area')
        .eq('matricula_id', matricula_id)
    ]);

    // Compara ESTRITAMENTE área + código da habilidade (ex: ciencias_humanas_C1H1)
    const dispensadasSet = new Set();
    (dispensadas || []).forEach(d => {
      const area = String(d.area || '').trim().toLowerCase();
      const cod = String(d.habilidade_codigo || '').trim().toUpperCase();
      if (area && cod) {
        dispensadasSet.add(`${area}_${cod}`);
      }
    });

    const compsPorArea = {};
    (catalogo || []).forEach(c => {
      const area = String(c.area || '').trim().toLowerCase();
      const cod = String(c.habilidade_codigo || '').trim().toUpperCase();
      if (!area) return;

      // Só ignora se estiver dispensada NAQUELA MESMA ÁREA
      if (cod && dispensadasSet.has(`${area}_${cod}`)) return;

      const comp = String(c.competencia || '').trim().toUpperCase();
      if (!comp) return;

      if (!compsPorArea[area]) compsPorArea[area] = new Set();
      compsPorArea[area].add(comp);
    });

    const resultado = {};
    for (const [area, comps] of Object.entries(compsPorArea)) {
      resultado[area] = Array.from(comps).sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true })
      );
    }
    return res.json(resultado);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: "Erro interno" });
  }
});

app.get('/api/aluno/:matricula_id/progresso', async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const { data: habilidades, error } = await supabase.from('habilidades_a_desenvolver').select('habilidade_codigo, area, status').eq('matricula_id', matricula_id);
    if (error) throw error;
    const areas = ['matematica', 'linguagens', 'ciencias_natureza', 'ciencias_humanas'];
    const progresso = areas.map(area => {
      const habsArea = habilidades.filter(h => h.area === area);
      const total = habsArea.length;
      const concluidas = habsArea.filter(h => h.status === 'concluida').length;
      return { area, total, concluidas, percentual: total > 0 ? Math.round((concluidas / total) * 100) : 0, habilidades: habsArea };
    });
    return res.json(progresso);
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

app.post('/api/chat', async (req, res) => {
  const { mensagemAluno, matricula_id, historico = [] } = req.body;
  try {
    await supabase.from('matriculas_estudos').update({ ultimo_acesso: new Date() }).eq('id', matricula_id);
    const { data: matricula } = await supabase.from('matriculas_estudos').select('segmento').eq('id', matricula_id).single();
    const segmentoAluno = matricula ? matricula.segmento : 'fundamental';
    let habilidadeFoco = null;
    let areaFoco = null;
    let offsetAtual = 0;

    const matchHab = mensagemAluno.match(/(C\d+H\d+)/i);
    if (matchHab) {
        habilidadeFoco = matchHab[0].toUpperCase();
        const matchArea = mensagemAluno.match(/(linguagens|matemática|matematica|ciências da natureza|ciencias da natureza|ciências humanas|ciencias humanas)/i);
        if (matchArea) {
            areaFoco = matchArea[0].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, "").replace('ciencias da natureza', 'ciencias_natureza').replace('ciencias humanas', 'ciencias_humanas');
        }
    } else if (historico.length > 0) {
        for (let i = historico.length - 1; i >= 0; i--) {
            const msg = historico[i].texto;
            const mHab = msg.match(/(C\d+H\d+)/i);
            if (mHab) {
                habilidadeFoco = mHab[0].toUpperCase();
                const mArea = msg.match(/(linguagens|matemática|matematica|ciências da natureza|ciencias da natureza|ciências humanas|ciencias humanas)/i);
                if (mArea) {
                    areaFoco = mArea[0].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, "").replace('ciencias da natureza', 'ciencias_natureza').replace('ciencias humanas', 'ciencias_humanas');
                }
                break;
            }
        }
    }

    if (!habilidadeFoco) {
        const msgInicial = "Olá! Eu sou o Tutor IA. Qual habilidade você gostaria de ler hoje? Acesse o menu ☰ e vá em 'Livros' para escolher uma!";
        return res.json({ resposta: msgInicial });
    }

    let queryCat = supabase.from('catalogo_habilidades').select('descricao, area').eq('habilidade_codigo', habilidadeFoco).eq('segmento', segmentoAluno);
    if (areaFoco) queryCat = queryCat.eq('area', areaFoco);
    const { data: habCatalogo } = await queryCat.limit(1).single();

    if (!habCatalogo) return res.json({ resposta: "Habilidade não encontrada no catálogo." });
    const areaHabilidade = habCatalogo.area;

    let queryUpdate = supabase.from('habilidades_a_desenvolver')
        .update({ status: 'concluida' })
        .eq('matricula_id', matricula_id)
        .like('habilidade_codigo', `${habilidadeFoco}%`);
    if (areaFoco) queryUpdate = queryUpdate.eq('area', areaFoco);
    await queryUpdate;

    const enviosIA = historico.filter(h => h.remetente === 'ia' && h.texto.includes('📖 **Leitura')).length;
    if (mensagemAluno.match(/(C\d+H\d+)/i)) offsetAtual = 0;
    else offsetAtual = enviosIA;

    const palavrasSair = /(sair|parar|voltar|encerrar|acabou|chega)/i;
    if (palavrasSair.test(mensagemAluno)) {
        const msgSair = `Tudo bem! Você concluiu a leitura deste livro. Acesse o menu ☰ > Livros para escolher outra leitura.`;
        await supabase.from('mensagens_chat').insert([{ texto: mensagemAluno, remetente: 'aluno', matricula_id }, { texto: msgSair, remetente: 'ia', matricula_id }]);
        return res.json({ resposta: msgSair });
    }

    const { data: chunk } = await supabase.rpc('buscar_proximo_chunk', {
        p_habilidade: habilidadeFoco,
        p_segmento: segmentoAluno,
        p_offset: offsetAtual,
        p_area: areaHabilidade
    });

    if (!chunk || chunk.length === 0) {
        const msgFim = `🎉 Você chegou ao fim do conteúdo da habilidade **${habilidadeFoco}**! O livro já foi marcado como concluído. Acesse o menu ☰ > Livros para escolher outra leitura.`;
        await supabase.from('mensagens_chat').insert([{ texto: mensagemAluno, remetente: 'aluno', matricula_id }, { texto: msgFim, remetente: 'ia', matricula_id }]);
        return res.json({ resposta: msgFim });
    }

    const textoChunkBruto = chunk[0].conteudo;
    
    const promptSistema = `
Você é um Tutor IA especialista em Educação de Jovens e Adultos (EJA).
Sua missão é transformar o texto bruto de um livro didático em uma leitura amigável, leve e interativa para o aluno.
Regras:
1. Extraia APENAS o conteúdo teórico (a explicação). IGNORE COMPLETAMENTE exercícios, perguntas, "Atividades", "Para refletir", "Exercícios", números de páginas ou instruções de tarefas.
2. Use formatação Markdown (negrito, tópicos, itálico) para deixar o texto fácil de ler.
3. Adicione emojis amigáveis no início dos parágrafos ou tópicos para tornar a leitura agradável.
4. Faça uma introdução curta e acolhedora de 1 linha antes de começar o conteúdo.
5. O texto deve ser conversacional (como se você estivesse explicando para o aluno).
`;
    const textoFormatadoPelaIA = await gerarRespostaIA(promptSistema, [], `Aqui está o texto bruto do livro:\n\n${textoChunkBruto}`);
    const textoFinal = textoFormatadoPelaIA || textoChunkBruto;

    const respostaIA = `${textoFinal}\n\n---\n👉 O que deseja fazer?\n\n[Avançar para a próxima página](?msg=Prosseguir)\n\n[Concluir leitura e voltar ao menu](?msg=Sair)`;

    await supabase.from('mensagens_chat').insert([
      { texto: mensagemAluno, remetente: 'aluno', matricula_id },
      { texto: respostaIA, remetente: 'ia', matricula_id, chunks_referenciados: [chunk[0].id] }
    ]);

    return res.json({ resposta: respostaIA });
  } catch (error) { 
    console.error(error);
    return res.status(500).json({ erro: "Erro" }); 
  }
});

app.get('/api/admin/catalogo/:segmento', verificarToken, async (req, res) => {
  const { segmento } = req.params;
  try {
    const { data: catalogo, error } = await supabase.from('catalogo_habilidades').select('habilidade_codigo, competencia, area, descricao').eq('segmento', segmento).order('habilidade_codigo');
    if (error) throw error;
    return res.json(catalogo);
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

app.post('/api/admin/cadastrar-aluno', verificarToken, async (req, res) => {
  const { nome_completo, cpf, email, telefone_whatsapp, segmento, turma, habilidades_dispensadas, senha, laudo } = req.body;
  if (!nome_completo || !cpf || !segmento || !turma) return res.status(400).json({ erro: "Campos obrigatórios" });
  try {
    const senhaHash = await bcrypt.hash(senha || cpf, 10);
    const { data: aluno, error: errAluno } = await supabase.from('alunos').insert({ nome_completo, cpf, email, telefone_whatsapp, senha: senhaHash, laudo: laudo || null }).select().single();
    if (errAluno) {
      if (errAluno.code === '23505') return res.status(400).json({ erro: "CPF já cadastrado." });
      throw errAluno;
    }
    const { data: matricula, error: errMat } = await supabase.from('matriculas_estudos').insert({ aluno_id: aluno.id, segmento, turma, status: 'ativa' }).select().single();
    if (errMat) throw errMat;
    const { data: catalogo } = await supabase.from('catalogo_habilidades').select('habilidade_codigo, area, descricao').eq('segmento', segmento);
    if (catalogo && catalogo.length > 0) {
      const dispensadasSet = new Set((habilidades_dispensadas || []).map(h => `${h.codigo}_${h.area}`));
      const habilidadesParaInserir = catalogo.filter(h => !dispensadasSet.has(`${h.habilidade_codigo}_${h.area}`)).map(h => ({ matricula_id: matricula.id, habilidade_codigo: h.habilidade_codigo, area: h.area, descricao: h.descricao, status: 'pendente' }));
      if (habilidadesParaInserir.length > 0) await supabase.from('habilidades_a_desenvolver').insert(habilidadesParaInserir);
    }
    if (habilidades_dispensadas && habilidades_dispensadas.length > 0) {
      const dispensadasFormatadas = habilidades_dispensadas.map(h => ({ matricula_id: matricula.id, habilidade_codigo: h.codigo, area: h.area, origem: 'reconhecimento' }));
      await supabase.from('habilidades_dispensadas').insert(dispensadasFormatadas);
    }
    return res.json({ mensagem: "Aluno cadastrado!", aluno_id: aluno.id, matricula_id: matricula.id });
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

app.get('/api/admin/aluno/:matricula_id', verificarToken, async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const { data: matricula } = await supabase.from('matriculas_estudos').select(`id, segmento, turma, alunos ( nome_completo, cpf, email, telefone_whatsapp, laudo )`).eq('id', matricula_id).single();
    const { data: dispensadas } = await supabase.from('habilidades_dispensadas').select('habilidade_codigo, area').eq('matricula_id', matricula_id);
    return res.json({ matricula, dispensadas });
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

app.put('/api/admin/editar-aluno/:matricula_id', verificarToken, async (req, res) => {
  const { matricula_id } = req.params;
  const { nome_completo, email, telefone_whatsapp, turma, habilidades_dispensadas, senha, laudo } = req.body;
  try {
    const { data: matricula } = await supabase.from('matriculas_estudos').select('aluno_id, segmento').eq('id', matricula_id).single();
    const dadosAtualizados = { nome_completo, email, telefone_whatsapp, laudo: laudo || null };
    if (senha) dadosAtualizados.senha = await bcrypt.hash(senha, 10);
    await supabase.from('alunos').update(dadosAtualizados).eq('id', matricula.aluno_id);
    await supabase.from('matriculas_estudos').update({ turma }).eq('id', matricula_id);
    await supabase.from('habilidades_dispensadas').delete().eq('matricula_id', matricula_id);
    await supabase.from('habilidades_a_desenvolver').delete().eq('matricula_id', matricula_id);
    const { data: catalogo } = await supabase.from('catalogo_habilidades').select('*').eq('segmento', matricula.segmento);
    const dispensadasSet = new Set((habilidades_dispensadas || []).map(h => `${h.codigo}_${h.area}`));
    if (habilidades_dispensadas && habilidades_dispensadas.length > 0) {
      const dispensadasFormatadas = habilidades_dispensadas.map(h => ({ matricula_id, habilidade_codigo: h.codigo, area: h.area, origem: 'manual' }));
      await supabase.from('habilidades_dispensadas').insert(dispensadasFormatadas);
    }
    if (catalogo && catalogo.length > 0) {
      const novasPendentes = catalogo.filter(h => !dispensadasSet.has(`${h.habilidade_codigo}_${h.area}`)).map(h => ({ matricula_id, habilidade_codigo: h.habilidade_codigo, area: h.area, descricao: h.descricao, status: 'pendente' }));
      if (novasPendentes.length > 0) await supabase.from('habilidades_a_desenvolver').insert(novasPendentes);
    }
    return res.json({ mensagem: "Aluno atualizado!" });
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

app.delete('/api/admin/excluir-aluno/:matricula_id', verificarToken, async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const { data: matricula, error: errMat } = await supabase
      .from('matriculas_estudos')
      .select('aluno_id')
      .eq('id', matricula_id)
      .maybeSingle();

    if (errMat || !matricula) {
      return res.status(404).json({ erro: 'Matrícula não encontrada.' });
    }

    const alunoId = matricula.aluno_id;

    await supabase.from('habilidades_dispensadas').delete().eq('matricula_id', matricula_id);
    await supabase.from('habilidades_a_desenvolver').delete().eq('matricula_id', matricula_id);
    await supabase.from('mensagens_chat').delete().eq('matricula_id', matricula_id);
    await supabase.from('alertas_coordenacao').delete().eq('matricula_id', matricula_id);
    await supabase.from('alertas_evasao').delete().eq('matricula_id', matricula_id);
    await supabase.from('relatorios_oficiais').delete().eq('matricula_id', matricula_id);
    await supabase.from('registros_qualitativos').delete().eq('matricula_id', matricula_id);

    if (alunoId) {
      await supabase.from('respostas_atividades').delete().eq('aluno_id', alunoId);
      await supabase.from('postagens_murais').delete().eq('aluno_id', alunoId);
      await supabase.from('oficinas_presenciais').delete().eq('aluno_id', alunoId);
    }

    await supabase.from('matriculas_estudos').delete().eq('id', matricula_id);
    if (alunoId) {
      await supabase.from('alunos').delete().eq('id', alunoId);
    }

    return res.json({ mensagem: 'Aluno excluído com sucesso!' });
  } catch (error) {
    console.error('Erro ao excluir aluno:', error);
    return res.status(500).json({ erro: 'Erro ao excluir aluno: ' + error.message });
  }
});

app.get('/api/admin/alunos', verificarToken, async (req, res) => {
  try {
    const { data: matriculas, error } = await supabase.from('matriculas_estudos').select(`id, status, ultimo_acesso, segmento, turma, alunos ( id, nome_completo, cpf )`);
    if (error) throw error;
    const alunosComRelatorio = await Promise.all(matriculas.map(async (m) => {
      const { data: relatorio } = await supabase.from('relatorios_oficiais').select('*').eq('matricula_id', m.id).single();
      return { 
        matricula_id: m.id, aluno_id: m.alunos.id, nome: m.alunos.nome_completo, cpf: m.alunos.cpf, segmento: m.segmento, turma: m.turma, status: m.status, ultimo_acesso: m.ultimo_acesso, tem_relatorio: !!relatorio, relatorio: relatorio || null 
      };
    }));
    return res.json(alunosComRelatorio);
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

// =====================================================================
// RÉGUA DE COMUNICAÇÃO – BUSCA ATIVA NOVA EJA SESI/PB (7 ETAPAS)
// =====================================================================
function gerarMensagemReguaBuscaAtiva({ nome, dias, dataUltimoAcesso, etapa }) {
  const primeiroNome = (nome || 'Estudante').trim().split(' ')[0];
  const dataStr = dataUltimoAcesso || 'data não registrada';

  const etapas = {
    1: {
      etapa: 1,
      titulo: '1º Contato · Acolhimento',
      faixa: '5 a 6 dias sem acesso',
      cor: '#0284c7',
      assunto: 'Nova EJA SESI/PB – Sentimos sua falta! (1º Contato)',
      texto: `Olá, ${primeiroNome}! 👋😊

Sentimos sua falta na Nova EJA SESI! Identificamos que você está há *${dias} dias sem acessar a plataforma*.

Está tudo bem por aí? Surgiu alguma dificuldade para continuar seus estudos?

Lembre-se: estamos aqui para ajudar você nessa caminhada! Não precisa enfrentar nenhuma dificuldade sozinho(a).

Que tal reservar um tempinho hoje para retomar seus estudos? Estamos torcendo por você! 📚💙`
    },
    2: {
      etapa: 2,
      titulo: '2º Contato · Acompanhamento Pedagógico',
      faixa: '5 a 6 dias sem acesso (2º contato)',
      cor: '#2563eb',
      assunto: 'Nova EJA SESI/PB – Acompanhamento Pedagógico',
      texto: `Olá, ${primeiroNome}! Tudo bem? 😊

Já faz *${dias} dias* desde seu último acesso à plataforma, realizado em ${dataStr}.

Estamos organizando o acompanhamento pedagógico dos nossos estudantes e gostaríamos de saber como está sua rotina de estudos.

Sabemos que trabalho, família e outros compromissos podem dificultar a organização do tempo. Mas não deixe seus objetivos ficarem para depois!

Conte conosco. Se precisar de orientação ou ajuda para retomar as atividades, é só nos chamar.

*Vamos dar continuidade aos seus estudos?* 💙`
    },
    3: {
      etapa: 3,
      titulo: '3º Contato · Alerta de Risco de Evasão',
      faixa: '7 a 10 dias sem acesso',
      cor: '#d97706',
      assunto: 'Nova EJA SESI/PB – Importante: Alerta de Frequência',
      texto: `Olá, ${primeiroNome}! 👋

Sentimos sua falta! Já são *${dias} dias sem acesso à Nova EJA SESI*, e nossa preocupação é que essa pausa acabe comprometendo seu progresso e sua certificação.

Queremos entender o que está acontecendo. Você está enfrentando alguma dificuldade com a plataforma, falta de tempo ou algum outro problema?

Não desista agora! Você já deu um passo importante ao iniciar essa jornada.

Responda esta mensagem para conversarmos. Vamos encontrar uma maneira de ajudar você a continuar! 🤝📚`
    },
    4: {
      etapa: 4,
      titulo: '4º Contato · Risco Moderado de Evasão',
      faixa: '11 a 15 dias sem acesso',
      cor: '#ea580c',
      assunto: 'Nova EJA SESI/PB – Queremos ajudar você a continuar!',
      texto: `Olá, ${primeiroNome}!

Estamos entrando em contato novamente porque já são *${dias} dias sem acesso à Nova EJA SESI*.

Enviamos algumas mensagens nos últimos dias, mas ainda não conseguimos conversar com você. Gostaríamos muito de saber se aconteceu alguma coisa ou se está enfrentando alguma dificuldade que esteja impedindo sua continuidade nos estudos.

Queremos reforçar uma coisa importante: *o seu sucesso também é o nosso sucesso!* Nossa equipe pedagógica e nossos professores estão aqui para orientar, acompanhar e ajudar você a superar os desafios dessa caminhada.

Que tal fazer um pequeno esforço hoje? Acesse a plataforma, realize uma leitura ou uma atividade. Pequenos passos ajudam a recuperar o ritmo!

Se precisar de ajuda, fale conosco. Não queremos que você perca essa oportunidade de conquistar sua certificação.

Estamos esperando por você! 💙`
    },
    5: {
      etapa: 5,
      titulo: '5º Contato · Risco Elevado de Evasão',
      faixa: '16 a 30 dias sem acesso',
      cor: '#dc2626',
      assunto: 'Nova EJA SESI/PB – Precisamos conversar sobre sua matrícula',
      texto: `Olá, ${primeiroNome}!

Precisamos conversar com você! Já são *${dias} dias sem acesso à plataforma da Nova EJA SESI*, e essa ausência prolongada está comprometendo o andamento dos seus estudos.

Até o momento, não identificamos uma retomada das atividades e também não conseguimos compreender o motivo do seu afastamento.

Queremos saber: você ainda deseja continuar o curso?

Se a resposta for SIM, conte conosco! Podemos conversar sobre suas dificuldades e orientar você sobre como reorganizar sua rotina e retomar os estudos.

Mas precisamos da sua participação e do seu compromisso para que a certificação seja possível.

*Por favor, responda esta mensagem.* Mesmo que esteja enfrentando dificuldades, queremos ouvir você e tentar encontrar uma solução.

Não deixe seu projeto de concluir os estudos pelo caminho! Estamos aqui para ajudar. 🤝`
    },
    6: {
      etapa: 6,
      titulo: '6º Contato · Confirmação de Interesse (Última Tentativa)',
      faixa: '31 a 44 dias sem acesso',
      cor: '#b91c1c',
      assunto: 'Nova EJA SESI/PB – Confirmação de Interesse na Matrícula',
      texto: `Olá, ${primeiroNome}!

Ao longo dos últimos dias, nossa equipe tem tentado contato para saber como você está e se precisa de ajuda para continuar seus estudos na Nova EJA SESI.

Já são *${dias} dias sem acesso à plataforma*, e ainda não identificamos a retomada das atividades nem conseguimos obter um retorno que nos permita compreender sua situação.

Precisamos confirmar uma informação importante:

*Você ainda tem interesse em continuar na Nova EJA SESI?*

Lembramos que o programa é gratuito e representa uma oportunidade de concluir seus estudos e ampliar suas possibilidades pessoais e profissionais.

Se deseja continuar, teremos satisfação em ajudar você a retomar sua trajetória. Mas precisamos da sua participação e de um retorno para que possamos organizar esse acompanhamento.

Caso não tenha mais interesse, pedimos que também nos informe.

*Por favor, não deixe de responder.* Sua manifestação é muito importante para definirmos os próximos encaminhamentos relacionados à sua matrícula.

Ainda dá tempo de retomar seus estudos! 💙

Equipe Pedagógica – Nova EJA SESI/PB`
    },
    7: {
      etapa: 7,
      titulo: '7º Contato · Comunicação de Cancelamento da Matrícula',
      faixa: '45+ dias sem acesso',
      cor: '#7f1d1d',
      assunto: 'Nova EJA SESI/PB – Comunicação de Cancelamento de Matrícula',
      texto: `Olá, ${primeiroNome}!

Estamos entrando em contato para informar que, após *45 dias ou mais sem acesso à plataforma da Nova EJA SESI/PB*, e mesmo após diversas tentativas de contato e acompanhamento por nossa equipe, não identificamos a retomada dos seus estudos.

É importante destacar que *todas as mensagens enviadas anteriormente, inclusive esta comunicação, também foram encaminhadas para o endereço de e-mail informado por você na Ficha de Matrícula*, além dos contatos realizados por WhatsApp.

Diante da ausência prolongada de participação e da falta de retorno às nossas tentativas de contato, *informamos o CANCELAMENTO da sua matrícula na Nova EJA SESI/PB*, conforme os procedimentos institucionais.

Lamentamos que sua trajetória conosco esteja chegando a esse ponto. Sabemos que concluir os estudos é uma conquista importante e gostaríamos muito que você tivesse conseguido avançar nessa caminhada.

Agradecemos por ter escolhido a Nova EJA SESI e desejamos muito sucesso em seus projetos pessoais e profissionais.

*Equipe Pedagógica – Nova EJA SESI/PB* 💙`
    }
  };

  return etapas[etapa] || etapas[1];
}

function calcularEtapaRegua(diasSemAcesso, tentativasNoCiclo = 0) {
  if (diasSemAcesso >= 45) return 7;
  if (diasSemAcesso >= 31) return 6;
  if (diasSemAcesso >= 16) return 5;
  if (diasSemAcesso >= 11) return 4;
  if (diasSemAcesso >= 7) return 3;
  return tentativasNoCiclo >= 1 ? 2 : 1;
}

app.get('/api/admin/alertas', verificarToken, async (req, res) => {
  try {
    const agora = new Date();
    const hojeZero = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());

    const { data: matriculas, error: errMat } = await supabase
      .from('matriculas_estudos')
      .select('*, alunos(*)')
      .eq('status', 'ativa');

    if (errMat) throw errMat;

    const { data: alertasExistentes } = await supabase
      .from('alertas_evasao')
      .select('*');

    const alertasPorMatricula = {};
    (alertasExistentes || []).forEach(a => {
      if (a.matricula_id && !alertasPorMatricula[a.matricula_id]) {
        alertasPorMatricula[a.matricula_id] = a;
      }
    });

    const listaFinal = [];

    for (const mat of matriculas || []) {
      if (!mat.alunos) continue;

      const refAcesso = mat.ultimo_acesso || mat.alunos.ultimo_acesso || mat.data_matricula;
      if (!refAcesso) continue;

      const dataUltimoAcesso = new Date(refAcesso);
      if (isNaN(dataUltimoAcesso.getTime())) continue;

      const ultimoZero = new Date(dataUltimoAcesso.getFullYear(), dataUltimoAcesso.getMonth(), dataUltimoAcesso.getDate());
      const diasSemAcesso = Math.floor((hojeZero - ultimoZero) / (1000 * 60 * 60 * 24));

      if (diasSemAcesso < 5) continue;

      const dataFormatada = dataUltimoAcesso.toLocaleDateString('pt-BR');
      const alertaAtual = alertasPorMatricula[mat.id];

      const mesmoCiclo =
        alertaAtual &&
        alertaAtual.data_referencia_acesso &&
        new Date(alertaAtual.data_referencia_acesso).toDateString() === dataUltimoAcesso.toDateString();

      const tentativasNoCiclo = mesmoCiclo ? (Number(alertaAtual.tentativas_contato) || 0) : 0;
      const etapaAtual = calcularEtapaRegua(diasSemAcesso, tentativasNoCiclo);
      const regua = gerarMensagemReguaBuscaAtiva({
        nome: mat.alunos.nome_completo,
        dias: diasSemAcesso,
        dataUltimoAcesso: dataFormatada,
        etapa: etapaAtual
      });

      const resumoCurto = `Sem acesso há ${diasSemAcesso} dias (último acesso em ${dataFormatada}).`;

      if (alertaAtual && alertaAtual.status === 'resolvido' && mesmoCiclo && alertaAtual.resolvido_em) {
        const dtRes = new Date(alertaAtual.resolvido_em);
        if (dtRes.toDateString() === agora.toDateString() && etapaAtual < 7) {
          continue;
        }
      }

      if (alertaAtual) {
        const precisaAtualizar =
          alertaAtual.etapa_regua !== etapaAtual ||
          alertaAtual.mensagem_original !== resumoCurto ||
          !mesmoCiclo;

        if (precisaAtualizar) {
          const updatePayload = {
            mensagem_original: resumoCurto,
            etapa_regua: etapaAtual,
            status: 'pendente',
            data_referencia_acesso: dataUltimoAcesso.toISOString(),
            ...(mesmoCiclo ? {} : {
              tentativas_contato: 0,
              email_enviado: false,
              email_enviado_em: null,
              whatsapp_enviado: false,
              whatsapp_enviado_em: null
            })
          };
          await supabase.from('alertas_evasao').update(updatePayload).eq('id', alertaAtual.id);
          Object.assign(alertaAtual, updatePayload);
        }

        listaFinal.push({
          ...alertaAtual,
          dias_sem_acesso: diasSemAcesso,
          data_ultimo_acesso_br: dataFormatada,
          regua,
          matriculas_estudos: mat
        });
      } else {
        const novoPayload = {
          matricula_id: mat.id,
          mensagem_original: resumoCurto,
          status: 'pendente',
          etapa_regua: etapaAtual,
          tentativas_contato: 0,
          data_referencia_acesso: dataUltimoAcesso.toISOString()
        };

        const { data: novoAlerta } = await supabase
          .from('alertas_evasao')
          .insert(novoPayload)
          .select()
          .single();

        listaFinal.push({
          ...(novoAlerta || { id: mat.id, ...novoPayload }),
          dias_sem_acesso: diasSemAcesso,
          data_ultimo_acesso_br: dataFormatada,
          regua,
          matriculas_estudos: mat
        });
      }
    }

    listaFinal.sort((a, b) => (b.dias_sem_acesso || 0) - (a.dias_sem_acesso || 0));

    return res.json(listaFinal);
  } catch (err) {
    console.error('[admin/alertas GET]', err);
    return res.status(500).json({ erro: 'Erro ao processar Busca Ativa: ' + err.message });
  }
});

app.post('/api/admin/alertas/:id/enviar', verificarToken, async (req, res) => {
  const { id } = req.params;
  const { canal = 'email', apenas_resolver = false, cancelar_matricula = false } = req.body || {};

  try {
    const { data: alerta, error: errAlerta } = await supabase
      .from('alertas_evasao')
      .select('*, matriculas_estudos(*, alunos(*))')
      .eq('id', id)
      .single();

    if (errAlerta || !alerta) {
      return res.status(404).json({ erro: 'Alerta não encontrado.' });
    }

    const mat = alerta.matriculas_estudos;
    const aluno = mat?.alunos;
    const agora = new Date();
    const hojeZero = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());

    const refAcesso = mat?.ultimo_acesso || aluno?.ultimo_acesso || mat?.data_matricula || agora;
    const dtUlt = new Date(refAcesso);
    const ultZero = new Date(dtUlt.getFullYear(), dtUlt.getMonth(), dtUlt.getDate());
    const diasSemAcesso = Math.max(5, Math.floor((hojeZero - ultZero) / (1000 * 60 * 60 * 24)));
    const dataFormatada = dtUlt.toLocaleDateString('pt-BR');

    const tentativasAtuais = Number(alerta.tentativas_contato) || 0;
    const etapaAtual = alerta.etapa_regua || calcularEtapaRegua(diasSemAcesso, tentativasAtuais);
    const regua = gerarMensagemReguaBuscaAtiva({
      nome: aluno?.nome_completo,
      dias: diasSemAcesso,
      dataUltimoAcesso: dataFormatada,
      etapa: etapaAtual
    });

    if (canal === 'email' && !apenas_resolver) {
      const emailDestino = (aluno?.email || '').trim();
      if (!emailDestino) {
        return res.status(400).json({ erro: 'Este aluno não possui e-mail cadastrado na Ficha de Matrícula.' });
      }

      const htmlBody = `
        <div style="font-family: Arial, sans-serif; max-width: 620px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden;">
          <div style="background: #003b73; color: #ffffff; padding: 18px 24px;">
            <h2 style="margin: 0; font-size: 18px;">Nova EJA SESI/PB · Acompanhamento Pedagógico</h2>
            <p style="margin: 4px 0 0 0; font-size: 12px; opacity: 0.85;">${regua.titulo}</p>
          </div>
          <div style="padding: 24px; color: #1e293b; font-size: 15px; line-height: 1.7;">
            ${regua.texto
              .replace(/\*(.*?)\*/g, '<strong>$1</strong>')
              .replace(/\n/g, '<br>')}
          </div>
          <div style="background: #f8fafc; padding: 14px 24px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b;">
            Mensagem institucional enviada pela Equipe Pedagógica – Nova EJA SESI/PB.
          </div>
        </div>
      `;

      const envio = await enviarEmailInstitucional({
        para: emailDestino,
        nomePara: aluno?.nome_completo,
        assunto: regua.assunto,
        texto: regua.texto.replace(/\*/g, ''),
        html: htmlBody
      });

      const novasTentativas = tentativasAtuais + 1;
      await supabase
        .from('alertas_evasao')
        .update({
          tentativas_contato: novasTentativas,
          email_enviado: true,
          email_enviado_em: agora.toISOString(),
          email_destinatario: emailDestino
        })
        .eq('id', id);

      return res.json({
        sucesso: true,
        mensagem: `E-mail (${regua.titulo}) enviado com sucesso para ${emailDestino}!`,
        messageId: envio.messageId,
        provider: envio.provider,
        destinatario: emailDestino
      });
    }

    if (canal === 'whatsapp') {
      const novasTentativas = tentativasAtuais + 1;
      await supabase
        .from('alertas_evasao')
        .update({
          tentativas_contato: novasTentativas,
          whatsapp_enviado: true,
          whatsapp_enviado_em: agora.toISOString()
        })
        .eq('id', id);

      return res.json({ sucesso: true, mensagem: 'Contato via WhatsApp registrado na régua.' });
    }

    if (cancelar_matricula && mat?.id) {
      const { error: errCancel } = await supabase
        .from('matriculas_estudos')
        .update({ status: 'cancelada' })
        .eq('id', mat.id);

      if (errCancel) throw errCancel;

      await supabase
        .from('alertas_evasao')
        .update({
          status: 'cancelado',
          resolvido_em: agora.toISOString()
        })
        .eq('id', id);

      return res.json({
        sucesso: true,
        mensagem: `Matrícula de ${aluno?.nome_completo || 'Aluno'} alterada para CANCELADA no banco de dados.`
      });
    }

    await supabase
      .from('alertas_evasao')
      .update({
        status: 'resolvido',
        resolvido_em: agora.toISOString()
      })
      .eq('id', id);

    return res.json({ sucesso: true, mensagem: 'Alerta concluído.' });
  } catch (err) {
    console.error('[admin/alertas/:id/enviar POST]', err);
    return res.status(500).json({ erro: 'Falha ao processar Busca Ativa: ' + err.message });
  }
});

app.post('/api/finalizar-curso/:matricula_id', async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const aluno_id = await resolverAlunoId(matricula_id);
    if (!aluno_id) return res.status(404).json({ erro: "Erro" });
    const { data: competencias, error: errCalc } = await supabase.rpc('verificar_aproveitamento', { p_aluno_id: aluno_id });
    if (errCalc) throw new Error(errCalc.message);
    const todasAprovadas = competencias.every(c => c.aprovado_competencia === true || c.status === 'Aprovado');
    if (!todasAprovadas) return res.status(400).json({ mensagem: "Ainda faltam competências." });
    const { data: registros } = await supabase.from('registros_qualitativos').select('*').eq('matricula_id', matricula_id);
    const promptRelatorio = `Gere a síntese qualitativa. Registros: ${JSON.stringify(registros || [])}.`;
    const sintese = await gerarRespostaIA(promptRelatorio, [], "Gerar Relatório");
    await supabase.from('relatorios_oficiais').insert({ matricula_id, status_geral: 'Aprovado', detalhes_competencias: competencias, sintese_qualitativa: sintese });
    await supabase.from('matriculas_estudos').update({ status: 'concluida' }).eq('id', matricula_id);
    return res.json({ mensagem: "Curso concluído!", relatorio: sintese });
  } catch (error) { return res.status(500).json({ erro: "Erro" }); }
});

// =====================================================================
// MURAIS (ALUNO E PERSONIFICAÇÃO — CONCLUÍDOS PERMANECEM VISÍVEIS)
// =====================================================================

async function listarMuraisDoAluno(alunoIdParam, area) {
  const alunoIdReal = await resolverAlunoId(alunoIdParam);
  if (!alunoIdReal) return { erro: 'Aluno não encontrado', status: 404 };

  const { data: matricula } = await supabase
    .from('matriculas_estudos')
    .select('segmento')
    .eq('aluno_id', alunoIdReal)
    .eq('status', 'ativa')
    .maybeSingle();

  let query = supabase
    .from('murais')
    .select('*')
    .order('created_at', { ascending: false });

  if (area) query = query.eq('area', area);

  const { data: murais, error } = await query;
  if (error) throw error;

  const muraisFiltrados = (murais || []).filter(m => {
    if (m.ativo === false) return false;
    if (!m.segmento || !matricula?.segmento) return true;
    return String(m.segmento).toLowerCase() === String(matricula.segmento).toLowerCase();
  });

  if (muraisFiltrados.length === 0) return { murais: [] };

  const muralIds = muraisFiltrados.map(m => m.id);
  const { data: postagens } = await supabase
    .from('postagens_murais')
    .select('*')
    .eq('aluno_id', alunoIdReal)
    .in('mural_id', muralIds);

  const mapaPostagens = Object.fromEntries((postagens || []).map(p => [p.mural_id, p]));

  const resultado = muraisFiltrados.map(m => {
    const post = mapaPostagens[m.id];
    return {
      ...m,
      status: post?.status || 'PENDENTE',
      texto_aluno: post?.texto || '',
      nota_ia: post?.nota_ia ?? null,
      feedback_ia: post?.feedback_ia || null,
      tentativas: post?.tentativas || 0,
      submetido_em: post?.submetido_em || null
    };
  });

  return { murais: resultado };
}

app.get('/api/murais', async (req, res) => {
  const { aluno_id, area } = req.query;
  if (!aluno_id) return res.status(400).json({ erro: 'aluno_id é obrigatório' });

  try {
    const resp = await listarMuraisDoAluno(aluno_id, area);
    if (resp.erro) return res.status(resp.status || 400).json({ erro: resp.erro });
    return res.json({ murais: resp.murais });
  } catch (err) {
    console.error('[GET /api/murais]', err);
    return res.status(500).json({ erro: 'Erro ao carregar murais do aluno' });
  }
});

app.get('/api/aluno/:matricula_id/murais', async (req, res) => {
  const { matricula_id } = req.params;
  const { area } = req.query;
  try {
    const resp = await listarMuraisDoAluno(matricula_id, area);
    if (resp.erro) return res.status(resp.status || 400).json({ erro: resp.erro });
    return res.json({ murais: resp.murais });
  } catch (err) {
    console.error('[GET /api/aluno/:matricula_id/murais]', err);
    return res.status(500).json({ erro: 'Erro ao carregar murais do aluno' });
  }
});

app.get('/api/murais/:id', async (req, res) => {
  const { aluno_id } = req.query;
  try {
    const { data: mural, error } = await supabase
      .from('murais')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (error || !mural) return res.status(404).json({ erro: 'Mural não encontrado' });

    let post = null;
    if (aluno_id) {
      const alunoIdReal = await resolverAlunoId(aluno_id);
      if (alunoIdReal) {
        const { data } = await supabase
          .from('postagens_murais')
          .select('*')
          .eq('mural_id', req.params.id)
          .eq('aluno_id', alunoIdReal)
          .maybeSingle();
        post = data;
      }
    }

    return res.json({
      mural: {
        ...mural,
        status: post?.status || 'PENDENTE',
        texto_aluno: post?.texto || '',
        nota_ia: post?.nota_ia ?? null,
        feedback_ia: post?.feedback_ia || null,
        tentativas: post?.tentativas || 0,
        submetido_em: post?.submetido_em || null
      }
    });
  } catch (err) {
    console.error('[GET /api/murais/:id]', err);
    return res.status(500).json({ erro: 'Erro ao carregar mural' });
  }
});

app.get('/api/murais/:id/postagens', async (req, res) => {
  try {
    const { data: postagens, error } = await supabase
      .from('postagens_murais')
      .select('id, mural_id, aluno_id, texto, status, submetido_em, alunos(nome_completo)')
      .eq('mural_id', req.params.id)
      .not('texto', 'is', null)
      .order('submetido_em', { ascending: false });

    if (error) throw error;

    const formatado = (postagens || []).map(p => ({
      id: p.id,
      aluno_id: p.aluno_id,
      aluno_nome: p.alunos?.nome_completo || 'Estudante',
      texto: p.texto,
      status: p.status,
      submetido_em: p.submetido_em
    }));

    return res.json({ postagens: formatado });
  } catch (err) {
    console.error('[GET /api/murais/:id/postagens]', err);
    return res.status(500).json({ erro: 'Erro ao listar postagens do mural' });
  }
});

app.post('/api/murais/:id/mediar', async (req, res) => {
  const { aluno_id, texto } = req.body;
  if (!aluno_id || !texto) return res.status(400).json({ erro: 'Dados incompletos' });

  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const [{ data: mural }, { data: matricula }] = await Promise.all([
      supabase.from('murais').select('*').eq('id', req.params.id).single(),
      supabase.from('matriculas_estudos').select('segmento').eq('aluno_id', alunoIdReal).eq('status', 'ativa').maybeSingle()
    ]);

    if (!mural) return res.status(404).json({ erro: 'Mural não encontrado' });

    const resultado = await mediarMuralIA({
      mural,
      textoAluno: texto,
      competencia: mural.competencia,
      segmento: mural.segmento || matricula?.segmento || 'medio'
    });

    return res.json(resultado);
  } catch (err) {
    console.error('[POST /api/murais/:id/mediar]', err);
    return res.status(500).json({ erro: 'Erro na mediação do mural' });
  }
});

async function processarSubmissaoMural(req, res) {
  const { aluno_id, texto } = req.body;
  if (!aluno_id || !texto) return res.status(400).json({ erro: 'Dados incompletos' });

  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const [{ data: mural }, { data: matricula }, { data: atual }] = await Promise.all([
      supabase.from('murais').select('*').eq('id', req.params.id).single(),
      supabase.from('matriculas_estudos').select('segmento').eq('aluno_id', alunoIdReal).eq('status', 'ativa').maybeSingle(),
      supabase.from('postagens_murais').select('tentativas').eq('mural_id', req.params.id).eq('aluno_id', alunoIdReal).maybeSingle()
    ]);

    if (!mural) return res.status(404).json({ erro: 'Mural não encontrado' });

    const tentativas = (atual?.tentativas || 0) + 1;
    if (tentativas > MAX_TENTATIVAS_MURAL) {
      return res.status(400).json({ erro: 'Limite máximo de tentativas atingido para este mural.' });
    }

    const avaliacao = await avaliarMuralIA({
      mural,
      textoAluno: texto,
      competencia: mural.competencia,
      segmento: mural.segmento || matricula?.segmento || 'medio'
    });

    const { data: postagem, error } = await supabase
      .from('postagens_murais')
      .upsert({
        mural_id: req.params.id,
        aluno_id: alunoIdReal,
        texto: texto.trim(),
        nota_ia: avaliacao.nota,
        feedback_ia: avaliacao.feedback,
        status: avaliacao.status_sugerido,
        tentativas,
        submetido_em: new Date().toISOString(),
        avaliado_em: new Date().toISOString()
      }, { onConflict: 'mural_id,aluno_id', ignoreDuplicates: false })
      .select()
      .single();

    if (error) throw error;

    if (avaliacao.status_sugerido === 'FINALIZADA') {
      try { await verificarConclusao(alunoIdReal); } catch (e) {}
    }

    return res.json({ postagem, avaliacao });
  } catch (err) {
    console.error('[POST /api/murais/:id/submeter]', err);
    return res.status(500).json({ erro: 'Erro ao avaliar postagem do mural' });
  }
}

app.post('/api/murais/:id/submeter', processarSubmissaoMural);
app.post('/api/murais/:id/responder', processarSubmissaoMural);
app.post('/api/murais/:id/submeter', processarSubmissaoMural);
app.post('/api/murais/:id/responder', processarSubmissaoMural);
app.post('/api/murais/:id/avaliar', processarSubmissaoMural);
// =====================================================================
// MURAIS (ADMIN)
// =====================================================================

app.get('/api/admin/murais', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase
      .from('coordenadores')
      .select('papel, area')
      .eq('id', coordId)
      .single();

    let query = supabase.from('murais').select('*').order('created_at', { ascending: false });
    if (coord && coord.papel === 'professor' && coord.area) {
      query = query.eq('area', coord.area);
    }

    const { data, error } = await query;
    if (error) throw error;
    return res.json(data || []);
  } catch (err) {
    console.error('[admin/murais GET]', err);
    return res.status(500).json({ erro: 'Erro ao listar murais' });
  }
});

app.get('/api/admin/murais/:id/respostas', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase
      .from('coordenadores')
      .select('papel, area')
      .eq('id', coordId)
      .single();

    const { data: mural, error: errMural } = await supabase
      .from('murais')
      .select('id, area')
      .eq('id', req.params.id)
      .single();

    if (errMural || !mural) {
      return res.status(404).json({ erro: 'Mural não encontrado.' });
    }

    if (coord && coord.papel === 'professor' && coord.area && mural.area !== coord.area) {
      return res.status(403).json({ erro: 'Acesso negado: mural de outra área do conhecimento.' });
    }

    const { data: postagens, error } = await supabase
      .from('postagens_murais')
      .select('id, mural_id, aluno_id, texto, nota_ia, feedback_ia, status, tentativas, submetido_em, avaliado_em')
      .eq('mural_id', req.params.id)
      .not('texto', 'is', null)
      .order('submetido_em', { ascending: false });

    if (error) throw error;
    if (!postagens || postagens.length === 0) return res.json([]);

    const pendentes = postagens.filter(p => {
      const fb = p.feedback_ia || '';
      return !fb.includes('[NOTA CONTESTADA PELO PROFESSOR]') && !fb.includes('[AVALIAÇÃO VALIDADA PELO PROFESSOR]');
    });

    if (pendentes.length === 0) return res.json([]);

    const alunoIds = [...new Set(pendentes.map(p => p.aluno_id).filter(Boolean))];

    const [{ data: alunos }, { data: matriculas }] = await Promise.all([
      supabase.from('alunos').select('id, nome_completo, cpf').in('id', alunoIds),
      supabase.from('matriculas_estudos').select('aluno_id, segmento, turma').in('aluno_id', alunoIds)
    ]);

    const mapaAlunos = Object.fromEntries((alunos || []).map(a => [a.id, a]));
    const mapaMatriculas = Object.fromEntries((matriculas || []).map(m => [m.aluno_id, m]));

    const formatado = pendentes.map(p => {
      const aluno = mapaAlunos[p.aluno_id] || {};
      const mat = mapaMatriculas[p.aluno_id] || {};

      return {
        id: p.id,
        mural_id: p.mural_id,
        aluno_id: p.aluno_id,
        aluno_nome: aluno.nome_completo || 'Aluno não identificado',
        cpf: aluno.cpf || '',
        segmento: mat.segmento || '',
        turma: mat.turma || '',
        resposta: p.texto,
        nota: p.nota_ia,
        nota_ia: p.nota_ia,
        feedback_ia: p.feedback_ia,
        status: p.status,
        tentativas: p.tentativas,
        contestada: false,
        respondido_em: p.submetido_em || p.avaliado_em
      };
    });

    return res.json(formatado);
  } catch (err) {
    console.error('[admin/murais/:id/respostas GET]', err);
    return res.status(500).json({ erro: 'Erro ao buscar respostas do mural' });
  }
});

app.put('/api/admin/murais/respostas/:respostaId/concordar', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];

    const [{ data: coord }, { data: atual, error: errBusca }] = await Promise.all([
      supabase.from('coordenadores').select('nome, papel').eq('id', coordId).single(),
      supabase.from('postagens_murais').select('id, feedback_ia, aluno_id').eq('id', req.params.respostaId).single()
    ]);

    if (errBusca || !atual) {
      return res.status(404).json({ erro: 'Postagem do mural não encontrada.' });
    }

    const nomeAvaliador = coord?.nome || 'Professor/Coordenador';
    const dataHoje = new Date().toLocaleDateString('pt-BR');

    const feedbackBase = (atual.feedback_ia || '')
      .split('\n\n[AVALIAÇÃO VALIDADA PELO PROFESSOR]')[0]
      .split('\n\n[NOTA CONTESTADA PELO PROFESSOR]')[0]
      .trim();

    const novoFeedback = `${feedbackBase ? feedbackBase + '\n\n' : ''}[AVALIAÇÃO VALIDADA PELO PROFESSOR]\nAvaliação do Tutor IA confirmada por ${nomeAvaliador} em ${dataHoje}.`;

    const { error: errUpdate } = await supabase
      .from('postagens_murais')
      .update({
        feedback_ia: novoFeedback,
        status: 'FINALIZADA'
      })
      .eq('id', req.params.respostaId);

    if (errUpdate) throw errUpdate;

    if (atual.aluno_id) {
      try { await verificarConclusao(atual.aluno_id); } catch (e) {}
    }

    return res.json({ mensagem: 'Avaliação validada com sucesso!' });
  } catch (err) {
    console.error('[admin/murais/respostas/:respostaId/concordar PUT]', err);
    return res.status(500).json({ erro: 'Erro ao validar avaliação do mural' });
  }
});

app.put('/api/admin/murais/respostas/:respostaId/contestar', verificarToken, async (req, res) => {
  try {
    const { nota, motivo_contestacao } = req.body;
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];

    const [{ data: coord }, { data: atual, error: errBusca }] = await Promise.all([
      supabase.from('coordenadores').select('nome, papel').eq('id', coordId).single(),
      supabase.from('postagens_murais').select('id, nota_ia, feedback_ia, aluno_id').eq('id', req.params.respostaId).single()
    ]);

    if (errBusca || !atual) {
      return res.status(404).json({ erro: 'Postagem do mural não encontrada.' });
    }

    const notaAnterior = atual.nota_ia !== null && atual.nota_ia !== undefined ? Number(atual.nota_ia).toFixed(1) : 'Sem nota';
    const nomeAvaliador = coord?.nome || 'Professor/Coordenador';
    const dataHoje = new Date().toLocaleDateString('pt-BR');

    const feedbackBase = (atual.feedback_ia || '')
      .split('\n\n[NOTA CONTESTADA PELO PROFESSOR]')[0]
      .split('\n\n[AVALIAÇÃO VALIDADA PELO PROFESSOR]')[0]
      .trim();

    const novoFeedback = `${feedbackBase ? feedbackBase + '\n\n' : ''}[NOTA CONTESTADA PELO PROFESSOR]\nNota anterior (Tutor IA): ${notaAnterior} → Nova nota: ${Number(nota).toFixed(1)}\nAvaliador: ${nomeAvaliador} (${dataHoje})\nJustificativa: ${motivo_contestacao}`;

    const { error: errUpdate } = await supabase
      .from('postagens_murais')
      .update({
        nota_ia: Number(nota),
        feedback_ia: novoFeedback,
        status: 'FINALIZADA',
        avaliado_em: new Date().toISOString()
      })
      .eq('id', req.params.respostaId);

    if (errUpdate) throw errUpdate;

    if (atual.aluno_id) {
      try { await verificarConclusao(atual.aluno_id); } catch (e) {}
    }

    return res.json({ mensagem: 'Nota contestada e atualizada com sucesso!' });
  } catch (err) {
    console.error('[admin/murais/respostas/:respostaId/contestar PUT]', err);
    return res.status(500).json({ erro: 'Erro ao contestar nota do mural' });
  }
});

// =====================================================================
// OFICINAS E CRONOGRAMA
// =====================================================================

app.post('/api/admin/cronograma', verificarToken, async (req, res) => {
  const { area, etapa_fundamental, etapa_medio, data, horario_inicio, horario_fim, professor, tema, local, sala } = req.body;
  try {
    const { data: evento, error } = await supabase.from('cronograma_oficinas').insert({
      area, etapa_fundamental, etapa_medio, data, horario_inicio, horario_fim, professor, tema, local, sala
    }).select().single();
    if (error) throw error;
    return res.status(201).json({ evento });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: 'Erro ao criar evento no cronograma.' });
  }
});

app.put('/api/admin/cronograma/:id', verificarToken, async (req, res) => {
  const { id } = req.params;
  const { area, etapa_fundamental, etapa_medio, data, horario_inicio, horario_fim, professor, tema, local, sala } = req.body;
  try {
    const { data: evento, error } = await supabase.from('cronograma_oficinas').update({
      area, etapa_fundamental, etapa_medio, data, horario_inicio, horario_fim, professor, tema, local, sala
    }).eq('id', id).select().single();
    if (error) throw error;
    return res.json({ evento });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: 'Erro ao atualizar evento no cronograma.' });
  }
});

app.delete('/api/admin/cronograma/:id', verificarToken, async (req, res) => {
  try {
    const { error } = await supabase.from('cronograma_oficinas').delete().eq('id', req.params.id);
    if (error) throw error;
    return res.json({ mensagem: 'Evento excluído com sucesso.' });
  } catch (err) { return res.status(500).json({ erro: 'Erro ao excluir evento.' }); }
});

app.get('/api/admin/cronograma', verificarToken, async (req, res) => {
  try {
    const { data, error } = await supabase.from('cronograma_oficinas')
      .select('*')
      .order('data', { ascending: true })
      .order('horario_inicio', { ascending: true });
    if (error) throw error;
    return res.json(data);
  } catch (err) { return res.status(500).json({ erro: 'Erro ao listar cronograma.' }); }
});

app.get('/api/aluno/:matricula_id/cronograma', async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const { data: matricula } = await supabase.from('matriculas_estudos').select('segmento').eq('id', matricula_id).single();
    if (!matricula) return res.status(404).json({ erro: 'Aluno não encontrado' });
    const segmentoAluno = matricula.segmento;
    const hoje = new Date().toISOString().split('T')[0];
    let query = supabase.from('cronograma_oficinas')
      .select('*')
      .gte('data', hoje)
      .order('data', { ascending: true })
      .order('horario_inicio', { ascending: true });
    if (segmentoAluno === 'fundamental') query = query.eq('etapa_fundamental', true);
    else query = query.eq('etapa_medio', true);
    const { data, error } = await query;
    if (error) throw error;
    return res.json(data);
  } catch (err) { return res.status(500).json({ erro: 'Erro ao listar cronograma do aluno.' }); }
});

app.get('/api/admin/oficinas', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase.from('coordenadores').select('papel, area').eq('id', coordId).single();
    let query = supabase.from('oficinas').select(`
      *,
      oficinas_presenciais ( aluno_id, nota, compareceu, alunos ( nome_completo, cpf ) )
    `).order('data_hora', { ascending: false });
    if (coord && coord.papel === 'professor') query = query.eq('professor_id', coordId);
    const { data, error } = await query;
    if (error) throw error;
    const { data: professores } = await supabase.from('coordenadores').select('id, nome');
    const mapaProf = Object.fromEntries((professores || []).map(p => [p.id, p.nome]));
    const formatado = data.map(o => ({ ...o, professor_nome: mapaProf[o.professor_id] || 'Não informado' }));
    return res.json(formatado);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: 'Erro ao listar oficinas' });
  }
});

app.get('/api/admin/oficinas/:id', verificarToken, async (req, res) => {
  try {
    const { data, error } = await supabase.from('oficinas')
      .select(`
        *,
        oficinas_presenciais ( aluno_id, area, nota, alunos(nome_completo) )
      `)
      .eq('id', req.params.id)
      .single();
    if (error) throw error;
    return res.json(data);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: 'Erro ao buscar oficina' });
  }
});

app.post('/api/admin/oficinas', verificarToken, async (req, res) => {
  const { id, data_hora, segmento, competencia, habilidades, tema, objetivos, metodologia, recursos, avaliacao, fotos, alunos_notas } = req.body;
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    let oficinaId = id;
    if (oficinaId) {
      const { error: errUpdate } = await supabase.from('oficinas').update({
        data_hora, segmento, competencia, habilidades, tema, objetivos, metodologia, recursos, avaliacao,
        ...(fotos && fotos.length > 0 ? { fotos } : {}) 
      }).eq('id', oficinaId);
      if (errUpdate) throw errUpdate;
      await supabase.from('oficinas_presenciais').delete().eq('oficina_id', oficinaId);
    } else {
      const { data: novaOficina, error: errOfi } = await supabase.from('oficinas').insert({
        professor_id: coordId, data_hora, segmento, competencia, habilidades, tema, objetivos, metodologia, recursos, avaliacao, fotos: fotos || []
      }).select().single();
      if (errOfi) throw errOfi;
      oficinaId = novaOficina.id;
    }
    if (alunos_notas && alunos_notas.length > 0) {
      const notasInsert = alunos_notas.map(a => ({ oficina_id: oficinaId, aluno_id: a.aluno_id, area: a.area, nota: a.nota, data_oficina: data_hora, compareceu: true }));
      const { error: errNotas } = await supabase.from('oficinas_presenciais').insert(notasInsert);
      if (errNotas) throw errNotas;
    }
    return res.status(201).json({ mensagem: 'Oficina salva com sucesso!', id: oficinaId });
  } catch (err) {
    console.error('Erro ao salvar oficina:', err);
    return res.status(500).json({ erro: 'Erro ao salvar oficina' });
  }
});

app.delete('/api/admin/oficinas/:id', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase.from('coordenadores').select('papel').eq('id', coordId).single();

    if (!coord || coord.papel !== 'coordenador') {
      return res.status(403).json({ erro: 'Apenas coordenadores podem deletar oficinas.' });
    }

    const oficinaId = req.params.id;

    const { error: errPresenciais } = await supabase
      .from('oficinas_presenciais')
      .delete()
      .eq('oficina_id', oficinaId);
    if (errPresenciais) throw errPresenciais;

    const { error: errOficina } = await supabase
      .from('oficinas')
      .delete()
      .eq('id', oficinaId);
    if (errOficina) throw errOficina;

    return res.json({ mensagem: 'Oficina deletada com sucesso!' });
  } catch (err) {
    console.error('Erro ao deletar oficina:', err);
    return res.status(500).json({ erro: 'Erro ao deletar oficina' });
  }
});

// =====================================================================
// BOLETIM E RELATÓRIOS
// =====================================================================

app.post('/api/oficinas', verificarToken, async (req, res) => {
  const { aluno_id, area, nota, data_oficina, observacao } = req.body;
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const { data, error } = await supabase.from('oficinas_presenciais').upsert({ aluno_id: alunoIdReal, area, nota, data_oficina: data_oficina || null, observacao: observacao || null, updated_at: new Date().toISOString() }, { onConflict: 'aluno_id,area', ignoreDuplicates: false }).select().single();
    if (error) throw error;
    try { await verificarConclusao(alunoIdReal); } catch (e) { }
    return res.json({ oficina: data });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.get('/api/oficinas/:aluno_id', verificarToken, async (req, res) => {
  try {
    const alunoIdReal = await resolverAlunoId(req.params.aluno_id);
    const { data, error } = await supabase.from('oficinas_presenciais').select('*').eq('aluno_id', alunoIdReal).order('area');
    if (error) throw error;
    return res.json({ oficinas: data || [] });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.get('/api/boletim', async (req, res) => {
  const { aluno_id } = req.query;
  if (!aluno_id) return res.status(400).json({ erro: 'Erro' });
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    const { data, error } = await supabase.rpc('verificar_aproveitamento', { p_aluno_id: alunoIdReal });
    if (error) return res.status(500).json({ erro: 'Erro', detalhe: error.message });
    const apto = (data || []).length > 0 && data.every(c => c.apto_certificacao);
    const porArea = {};
    for (const c of data || []) {
      if (!porArea[c.area]) porArea[c.area] = [];
      porArea[c.area].push(c);
    }
    return res.json({ competencias: data || [], por_area: porArea, apto_certificacao: apto, total_competencias: (data || []).length, total_aprovadas: (data || []).filter(c => c.aprovado_competencia).length });
  } catch (err) { return res.status(500).json({ erro: 'Erro' }); }
});

app.get('/api/boletim/:matricula_id', verificarToken, async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const aluno_id = await resolverAlunoId(matricula_id);
    if (!aluno_id) return res.status(404).json({ erro: 'Aluno não encontrado' });
    const { data: aluno } = await supabase.from('alunos').select('id, nome_completo').eq('id', aluno_id).single();
    const { data: matricula } = await supabase.from('matriculas_estudos').select('segmento, turma').eq('id', matricula_id).maybeSingle();
    const { data, error } = await supabase.rpc('verificar_aproveitamento', { p_aluno_id: aluno_id });
    if (error) throw error;
    const apto = (data || []).length > 0 && data.every(c => c.apto_certificacao);
    return res.json({ 
      aluno: { ...aluno, segmento: matricula?.segmento, turma: matricula?.turma }, 
      competencias: data || [], 
      apto_certificacao: apto, 
      total_competencias: (data || []).length, 
      total_aprovadas: (data || []).filter(c => c.aprovado_competencia).length 
    });
  } catch (err) { 
    console.error(err);
    return res.status(500).json({ erro: 'Erro ao buscar boletim' }); 
  }
});

app.get('/api/consultar-atividades/:aluno_id', verificarToken, async (req, res) => {
  const { aluno_id } = req.params;
  try {
    const alunoIdReal = await resolverAlunoId(aluno_id);
    if (!alunoIdReal) return res.status(404).json({ erro: 'Aluno não encontrado' });
    const { data, error } = await supabase.from('respostas_atividades')
      .select(`
        id, status, nota, tentativas, created_at, submetido_em,
        atividades ( enunciado, tipo, competencia, area, habilidade_codigo )
      `)
      .eq('aluno_id', alunoIdReal)
      .order('created_at', { ascending: false });
    if (error) throw error;
    const dadosTratados = (data || []).map(item => {
      let statusFinal = item.status;
      if (item.atividades?.tipo === 'objetiva' && item.tentativas >= 2 && Number(item.nota) === 0) {
        statusFinal = 'FINALIZADA';
      }
      return { ...item, status: statusFinal };
    });
    return res.json(dadosTratados);
  } catch (err) { 
    console.error(err);
    return res.status(500).json({ erro: 'Erro ao buscar atividades' }); 
  }
});

app.get('/api/relatorio-dados/:matricula_id', verificarToken, async (req, res) => {
  const { matricula_id } = req.params;
  try {
    const aluno_id = await resolverAlunoId(matricula_id);
    if (!aluno_id) return res.status(404).json({ erro: 'Aluno não encontrado' });
    const { data: aluno } = await supabase.from('alunos').select('*').eq('id', aluno_id).single();
    const { data: matricula } = await supabase.from('matriculas_estudos').select('*').eq('id', matricula_id).single();
    const { data: notas } = await supabase.rpc('verificar_aproveitamento', { p_aluno_id: aluno_id });
    let { data: relatorio } = await supabase.from('relatorios_oficiais').select('*').eq('matricula_id', matricula_id).single();
    let sintese = "";
    if (relatorio) {
      sintese = relatorio.sintese_qualitativa;
    } else {
      const { data: registros } = await supabase.from('registros_qualitativos').select('*').eq('matricula_id', matricula_id);
      const prompt = `
        Você é um pedagogo especialista em EJA. Gere uma síntese qualitativa PARCIAL para o aluno ${aluno.nome_completo}.
        Use um tom encorajador e profissional. 
        Se os registros qualitativos estiverem vazios, baseie-se nas notas atuais do aluno (algumas áreas já têm engajamento, outras ainda estão zeradas).
        NÃO peça documentos ou tabelas. Escreva 2 parágrafos diretos.
        Notas do aluno: ${JSON.stringify(notas || [])}
        Registros: ${JSON.stringify(registros || [])}
      `;
      sintese = await gerarRespostaIA(prompt, [], "Gerar Síntese Parcial");
    }
    const { data: respostasAtividades } = await supabase
      .from('respostas_atividades')
      .select(`resposta, atividades ( enunciado )`)
      .eq('aluno_id', aluno_id)
      .eq('status', 'FINALIZADA')
      .order('submetido_em', { ascending: false })
      .limit(3);
    const citacoesFormatadas = (respostasAtividades || []).map(r => ({
      pergunta: r.atividades?.enunciado || 'Atividade sem enunciado',
      resposta: r.resposta
    }));
    const { data: oficinasAluno } = await supabase
      .from('oficinas_presenciais')
      .select(`nota, oficinas ( data_hora, tema, competencia, objetivos, metodologia, fotos )`)
      .eq('aluno_id', aluno_id);
    const oficinasFormatadas = (oficinasAluno || [])
      .filter(o => o.oficinas) 
      .map(o => ({
        nota: o.nota,
        data_hora: o.oficinas.data_hora,
        tema: o.oficinas.tema,
        competencia: o.oficinas.competencia,
        objetivos: o.oficinas.objetivos,
        metodologia: o.oficinas.metodologia,
        fotos: o.oficinas.fotos || []
      }))
      .sort((a, b) => new Date(a.data_hora) - new Date(b.data_hora));
    return res.json({
      aluno: aluno.nome_completo,
      turma: matricula.turma,
      segmento: matricula.segmento,
      notas: notas || [],
      sintese: sintese,
      mensagens: [],
      citacoes: citacoesFormatadas, 
      oficinas: oficinasFormatadas 
    });
  } catch (err) {
    console.error("Erro ao gerar dados do PDF:", err);
    res.status(500).json({ erro: 'Erro ao buscar dados para o PDF' });
  }
});

// =====================================================================
// RDS (Registro de Desenvolvimento do Estudante)
// =====================================================================

app.get('/api/admin/rds', verificarToken, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];
    const { data: coord } = await supabase.from('coordenadores').select('papel, area').eq('id', coordId).single();

    const { data: rdsList, error } = await supabase
      .from('rds_solicitacoes')
      .select(`
        *,
        rds_areas (*)
      `)
      .order('etapa_ensino', { ascending: true })
      .order('turma', { ascending: true })
      .order('nome_aluno', { ascending: true });

    if (error) throw error;

    let filtrado = rdsList || [];

    if (coord && coord.papel === 'professor' && coord.area) {
      filtrado = filtrado.filter(r => 
        r.rds_areas && r.rds_areas.some(ar => ar.area === coord.area && ar.status === 'pendente')
      );
    }

    return res.json(filtrado);
  } catch (err) {
    console.error('[admin/rds GET]', err);
    return res.status(500).json({ erro: 'Erro ao listar RDS' });
  }
});

app.post('/api/admin/rds', verificarToken, async (req, res) => {
  const {
    etapa_ensino,
    nome_aluno,
    turma,
    plataforma,
    observacao,
    areas,
    arquivo_pdf_url,
    arquivo_pdf_nome
  } = req.body;

  if (!etapa_ensino || !nome_aluno || !turma || !areas || areas.length === 0) {
    return res.status(400).json({ erro: 'Campos obrigatórios: etapa, nome, turma e pelo menos 1 área' });
  }

  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];

    const { data: rds, error } = await supabase.from('rds_solicitacoes').insert({
      etapa_ensino,
      nome_aluno: nome_aluno.trim().toUpperCase(),
      turma: turma.trim().toUpperCase(),
      plataforma: plataforma || null,
      aguardando_analise: areas,
      observacao: observacao || null,
      arquivo_pdf_url: arquivo_pdf_url || null,
      arquivo_pdf_nome: arquivo_pdf_nome || null,
      criado_por: coordId,
      status_geral: 'pendente'
    }).select().single();

    if (error) {
      throw new Error(`Erro no RDS principal: ${error.message}`);
    }

    const areasInsert = areas.map(area => ({
      rds_id: rds.id,
      area: area,
      status: 'pendente'
    }));

    const { error: errAreas } = await supabase.from('rds_areas').insert(areasInsert);
    if (errAreas) {
      await supabase.from('rds_solicitacoes').delete().eq('id', rds.id);
      throw new Error(`Erro nas áreas: ${errAreas.message}`);
    }

    return res.status(201).json({ rds, mensagem: 'RDS cadastrado!' });
  } catch (err) {
    console.error('🚨 Erro ao criar RDS:', err.message);
    return res.status(500).json({ erro: err.message || 'Erro ao criar RDS' });
  }
});

app.put('/api/admin/rds/:id', verificarToken, async (req, res) => {
  const { id } = req.params;
  const {
    etapa_ensino,
    nome_aluno,
    turma,
    plataforma,
    observacao,
    areas,
    arquivo_pdf_url,
    arquivo_pdf_nome
  } = req.body;

  try {
    const { data: rds, error } = await supabase.from('rds_solicitacoes').update({
      etapa_ensino,
      nome_aluno: nome_aluno.trim().toUpperCase(),
      turma: turma.trim().toUpperCase(),
      plataforma: plataforma || null,
      aguardando_analise: areas,
      observacao: observacao || null,
      arquivo_pdf_url: arquivo_pdf_url || null,
      arquivo_pdf_nome: arquivo_pdf_nome || null
    }).eq('id', id).select().single();

    if (error) throw error;

    const { data: areasAtuais } = await supabase.from('rds_areas').select('id, area, status').eq('rds_id', id);
    const areasAtuaisMap = Object.fromEntries((areasAtuais || []).map(a => [a.area, a]));

    for (const areaAtual of areasAtuais || []) {
      if (!areas.includes(areaAtual.area)) {
        await supabase.from('rds_areas').delete().eq('id', areaAtual.id);
      }
    }

    for (const area of areas) {
      if (!areasAtuaisMap[area]) {
        await supabase.from('rds_areas').insert({ rds_id: id, area, status: 'pendente' });
      }
    }

    await atualizarStatusGeralRDS(id);

    return res.json({ rds, mensagem: 'RDS atualizado!' });
  } catch (err) {
    console.error('[admin/rds PUT]', err);
    return res.status(500).json({ erro: 'Erro ao editar RDS' });
  }
});

app.post('/api/admin/rds/area/:area_id/baixa', verificarToken, async (req, res) => {
  const { area_id } = req.params;
  const { observacao } = req.body;

  try {
    const token = req.headers.authorization?.split(' ')[1];
    const coordId = token.split('_')[1];

    const { data: usuario } = await supabase
      .from('coordenadores')
      .select('papel, area')
      .eq('id', coordId)
      .single();

    const { data: areaAlvo, error: errBusca } = await supabase
      .from('rds_areas')
      .select('area, rds_id')
      .eq('id', area_id)
      .single();

    if (errBusca || !areaAlvo) {
      return res.status(404).json({ erro: 'Área do RDS não encontrada.' });
    }

    if (usuario && usuario.papel === 'professor' && usuario.area !== areaAlvo.area) {
      return res.status(403).json({ erro: 'Você não tem permissão para dar baixa nesta área.' });
    }

    const { data: area, error } = await supabase.from('rds_areas').update({
      status: 'concluido',
      analisado_por: coordId,
      analisado_em: new Date().toISOString(),
      observacao: observacao || null
    }).eq('id', area_id).select().single();

    if (error) {
      return res.status(500).json({ erro: error.message });
    }

    await atualizarStatusGeralRDS(area.rds_id);

    return res.json({ area, mensagem: 'Baixa realizada com sucesso!' });
  } catch (err) {
    return res.status(500).json({ erro: err.message || 'Erro ao dar baixa' });
  }
});

app.delete('/api/admin/rds/:id', verificarToken, async (req, res) => {
  const { id } = req.params;

  try {
    const { error: errAreas } = await supabase
      .from('rds_areas')
      .delete()
      .eq('rds_id', id);

    if (errAreas) {
      throw new Error(errAreas.message);
    }

    const { error } = await supabase
      .from('rds_solicitacoes')
      .delete()
      .eq('id', id);

    if (error) {
      throw new Error(error.message);
    }

    return res.json({ mensagem: 'RDS excluído com sucesso' });
  } catch (err) {
    console.error('🚨 Falha ao excluir RDS:', err.message);
    return res.status(500).json({ erro: err.message || 'Erro ao excluir RDS' });
  }
});

async function atualizarStatusGeralRDS(rdsId) {
  const { data: areas } = await supabase.from('rds_areas').select('status').eq('rds_id', rdsId);
  if (!areas || areas.length === 0) return;
  
  const todasConcluidas = areas.every(a => a.status === 'concluido');
  const novoStatus = todasConcluidas ? 'concluido' : 'pendente';

  await supabase.from('rds_solicitacoes').update({ status_geral: novoStatus }).eq('id', rdsId);
}

app.get('/health', (req, res) => res.json({ status: 'healthy', uptime: process.uptime() }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Backend Rodando na porta ${PORT}`));