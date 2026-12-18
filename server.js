require('dotenv').config()
const express = require('express')
const cors = require('cors')
const { createClient } = require('@supabase/supabase-js')
const Anthropic = require('@anthropic-ai/sdk')
const { PDFParse } = require('pdf-parse')

const REQUIRED = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'ANTHROPIC_API_KEY', 'FRONTEND_URL']
for (const key of REQUIRED) {
  if (!process.env[key]) console.warn(`[warn] env ${key} não configurada`)
}

const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

// cliente admin (service role) — só usado pra excluir conta (precisa apagar o usuário do Auth,
// o que a chave anon/RLS não permite). Sem essa env var, a exclusão de conta fica indisponível.
const supabaseAdmin = process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  : null

const app = express()
app.use(cors({ origin: process.env.FRONTEND_URL || '*' }))
app.use(express.json({ limit: '2mb' }))

app.get('/health', (req, res) => res.json({ ok: true, build: 'campusflow-v1' }))

// cliente Supabase com o JWT do usuário — RLS garante isolamento, sem precisar de service key
function supabaseForToken(token) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  })
}

async function authMiddleware(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ error: 'Token ausente' })
  const sb = supabaseForToken(token)
  const { data, error } = await sb.auth.getUser(token)
  if (error || !data?.user) return res.status(401).json({ error: 'Sessão inválida' })
  req.user = data.user
  req.sb = sb
  next()
}

// ===== PERFIL / ONBOARDING =====
app.get('/api/profile', authMiddleware, async (req, res) => {
  const { data, error } = await req.sb.from('profiles').select('*').eq('id', req.user.id).maybeSingle()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data || null)
})

app.post('/api/onboarding', authMiddleware, async (req, res) => {
  const { nome, faculdade, curso, periodo } = req.body
  const { data, error } = await req.sb
    .from('profiles')
    .upsert({
      id: req.user.id,
      email: req.user.email,
      nome,
      faculdade,
      curso,
      periodo,
      onboarding_completo: true,
    })
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

// ===== DISCIPLINAS =====
function calcularBoletim(disciplina, eventosDaDisciplina) {
  const avaliacoes = eventosDaDisciplina.filter((e) => e.peso != null && (e.tipo === 'prova' || e.tipo === 'trabalho'))
  const feitas = avaliacoes.filter((e) => e.concluido && e.nota != null)
  const pendentes = avaliacoes.filter((e) => !(e.concluido && e.nota != null))

  if (avaliacoes.length === 0 || !disciplina.nota_minima) return null

  const pesoFeito = feitas.reduce((s, e) => s + Number(e.peso), 0)
  const pontosFeitos = feitas.reduce((s, e) => s + Number(e.peso) * Number(e.nota), 0)
  const pesoPendente = pendentes.reduce((s, e) => s + Number(e.peso), 0)
  const pesoTotal = pesoFeito + pesoPendente

  const notaAtualPonderada = pesoFeito > 0 ? pontosFeitos / pesoFeito : null

  let notaNecessaria = null
  if (pesoPendente > 0) {
    notaNecessaria = (disciplina.nota_minima * pesoTotal - pontosFeitos) / pesoPendente
  }

  return {
    notaAtualPonderada,
    notaNecessaria,
    pesoPendente,
    avaliacoesFeitas: feitas.length,
    avaliacoesPendentes: pendentes.length,
  }
}

app.get('/api/disciplinas', authMiddleware, async (req, res) => {
  const [disciplinasRes, eventosRes] = await Promise.all([
    req.sb.from('disciplinas').select('*').order('created_at'),
    req.sb.from('eventos').select('disciplina_id, tipo, peso, nota, concluido').not('disciplina_id', 'is', null),
  ])
  if (disciplinasRes.error) return res.status(500).json({ error: disciplinasRes.error.message })
  if (eventosRes.error) return res.status(500).json({ error: eventosRes.error.message })

  const data = disciplinasRes.data.map((d) => ({
    ...d,
    boletim: calcularBoletim(d, eventosRes.data.filter((e) => e.disciplina_id === d.id)),
  }))
  res.json(data)
})

app.post('/api/disciplinas', authMiddleware, async (req, res) => {
  const { nome, professor, horario, local, cor, faltas_permitidas, nota_minima } = req.body
  if (!nome) return res.status(400).json({ error: 'Nome da disciplina é obrigatório' })
  const { data, error } = await req.sb
    .from('disciplinas')
    .insert({ user_id: req.user.id, nome, professor, horario, local, cor, faltas_permitidas, nota_minima })
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.put('/api/disciplinas/:id', authMiddleware, async (req, res) => {
  const fields = ['nome', 'professor', 'horario', 'local', 'cor', 'faltas_permitidas', 'faltas_usadas', 'nota_atual', 'nota_minima']
  const update = {}
  for (const f of fields) if (req.body[f] !== undefined) update[f] = req.body[f]
  const { data, error } = await req.sb.from('disciplinas').update(update).eq('id', req.params.id).select().single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.delete('/api/disciplinas/:id', authMiddleware, async (req, res) => {
  const { error } = await req.sb.from('disciplinas').delete().eq('id', req.params.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ===== MATERIAIS (arquivos privados por disciplina) =====
app.get('/api/materiais', authMiddleware, async (req, res) => {
  let query = req.sb.from('materiais').select('*').order('created_at', { ascending: false })
  if (req.query.disciplina_id) query = query.eq('disciplina_id', req.query.disciplina_id)
  const { data, error } = await query
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

// o upload do arquivo em si vai direto do frontend pro Supabase Storage (RLS cuida do isolamento);
// aqui só salvamos os metadados depois que o upload terminar
app.post('/api/materiais', authMiddleware, async (req, res) => {
  const { disciplina_id, nome, storage_path, tipo, tamanho } = req.body
  if (!nome || !storage_path) return res.status(400).json({ error: 'Nome e caminho do arquivo são obrigatórios' })
  const { data, error } = await req.sb
    .from('materiais')
    .insert({ user_id: req.user.id, disciplina_id, nome, storage_path, tipo, tamanho })
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.get('/api/materiais/:id/url', authMiddleware, async (req, res) => {
  const { data: material, error: e1 } = await req.sb.from('materiais').select('storage_path').eq('id', req.params.id).single()
  if (e1) return res.status(404).json({ error: 'Material não encontrado' })
  const { data, error } = await req.sb.storage.from('materiais').createSignedUrl(material.storage_path, 300)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ url: data.signedUrl })
})

app.delete('/api/materiais/:id', authMiddleware, async (req, res) => {
  const { data: material, error: e1 } = await req.sb.from('materiais').select('storage_path').eq('id', req.params.id).single()
  if (e1) return res.status(404).json({ error: 'Material não encontrado' })
  await req.sb.storage.from('materiais').remove([material.storage_path])
  const { error } = await req.sb.from('materiais').delete().eq('id', req.params.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ===== EVENTOS (provas, trabalhos, etc) =====
app.get('/api/eventos', authMiddleware, async (req, res) => {
  const { data, error } = await req.sb.from('eventos').select('*, disciplinas(nome, cor)').order('data_hora')
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.post('/api/eventos', authMiddleware, async (req, res) => {
  const { disciplina_id, tipo, titulo, descricao, data_hora, peso } = req.body
  if (!titulo || !data_hora) return res.status(400).json({ error: 'Título e data são obrigatórios' })
  const { data, error } = await req.sb
    .from('eventos')
    .insert({ user_id: req.user.id, disciplina_id, tipo: tipo || 'outro', titulo, descricao, data_hora, peso })
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.put('/api/eventos/:id', authMiddleware, async (req, res) => {
  const fields = ['disciplina_id', 'tipo', 'titulo', 'descricao', 'data_hora', 'peso', 'concluido', 'nota']
  const update = {}
  for (const f of fields) if (req.body[f] !== undefined) update[f] = req.body[f]
  const { data, error } = await req.sb.from('eventos').update(update).eq('id', req.params.id).select().single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.delete('/api/eventos/:id', authMiddleware, async (req, res) => {
  const { error } = await req.sb.from('eventos').delete().eq('id', req.params.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ===== TAREFAS =====
app.get('/api/tarefas', authMiddleware, async (req, res) => {
  let query = req.sb.from('tarefas').select('*').order('ordem')
  if (req.query.evento_id) query = query.eq('evento_id', req.query.evento_id)
  const { data, error } = await query
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.post('/api/tarefas', authMiddleware, async (req, res) => {
  const { evento_id, disciplina_id, titulo, ordem } = req.body
  if (!titulo) return res.status(400).json({ error: 'Título é obrigatório' })
  const { data, error } = await req.sb
    .from('tarefas')
    .insert({ user_id: req.user.id, evento_id, disciplina_id, titulo, ordem: ordem || 0 })
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.put('/api/tarefas/:id', authMiddleware, async (req, res) => {
  const fields = ['titulo', 'concluida', 'ordem']
  const update = {}
  for (const f of fields) if (req.body[f] !== undefined) update[f] = req.body[f]
  const { data, error } = await req.sb.from('tarefas').update(update).eq('id', req.params.id).select().single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.delete('/api/tarefas/:id', authMiddleware, async (req, res) => {
  const { error } = await req.sb.from('tarefas').delete().eq('id', req.params.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ===== DASHBOARD =====
app.get('/api/dashboard', authMiddleware, async (req, res) => {
  const agora = new Date().toISOString()
  const em7dias = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()

  const [eventosRes, tarefasRes, disciplinasRes] = await Promise.all([
    req.sb.from('eventos').select('*, disciplinas(nome, cor)').gte('data_hora', agora).lte('data_hora', em7dias).eq('concluido', false).order('data_hora'),
    req.sb.from('tarefas').select('*, disciplinas(nome)').eq('concluida', false).order('created_at'),
    req.sb.from('disciplinas').select('*'),
  ])

  if (eventosRes.error || tarefasRes.error || disciplinasRes.error) {
    return res.status(500).json({ error: eventosRes.error?.message || tarefasRes.error?.message || disciplinasRes.error?.message })
  }

  const disciplinasAtencao = (disciplinasRes.data || []).filter((d) => {
    if (!d.faltas_permitidas) return false
    return d.faltas_usadas / d.faltas_permitidas >= 0.7
  })

  res.json({
    proximosEventos: eventosRes.data,
    tarefasPendentes: tarefasRes.data,
    disciplinasAtencao,
    totalDisciplinas: (disciplinasRes.data || []).length,
  })
})

// ===== SIMULADOS =====
app.get('/api/simulados', authMiddleware, async (req, res) => {
  const { data, error } = await req.sb.from('simulados').select('*, disciplinas(nome, cor)').order('created_at', { ascending: false })
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.get('/api/simulados/:id', authMiddleware, async (req, res) => {
  const { data: simulado, error: e1 } = await req.sb.from('simulados').select('*, disciplinas(nome)').eq('id', req.params.id).single()
  if (e1) return res.status(500).json({ error: e1.message })
  const { data: questoes, error: e2 } = await req.sb.from('simulado_questoes').select('*').eq('simulado_id', req.params.id).order('ordem')
  if (e2) return res.status(500).json({ error: e2.message })
  res.json({ ...simulado, questoes })
})

app.post('/api/simulados', authMiddleware, async (req, res) => {
  const { titulo, disciplina_id, questoes } = req.body
  if (!titulo || !Array.isArray(questoes) || questoes.length === 0) {
    return res.status(400).json({ error: 'Título e ao menos uma questão são obrigatórios' })
  }
  const { data: simulado, error: e1 } = await req.sb
    .from('simulados')
    .insert({ user_id: req.user.id, titulo, disciplina_id, origem: 'manual' })
    .select()
    .single()
  if (e1) return res.status(500).json({ error: e1.message })

  const rows = questoes.map((q, i) => ({
    simulado_id: simulado.id,
    enunciado: q.enunciado,
    alternativas: q.alternativas,
    resposta_correta: q.resposta_correta,
    explicacao: q.explicacao || null,
    ordem: i,
  }))
  const { error: e2 } = await req.sb.from('simulado_questoes').insert(rows)
  if (e2) return res.status(500).json({ error: e2.message })

  res.json(simulado)
})

// baixa um material já salvo em Storage e extrai o texto (PDF ou .txt simples)
async function extrairTextoMaterial(sb, materialId, userId) {
  const { data: mat, error: e1 } = await sb.from('materiais').select('*').eq('id', materialId).single()
  if (e1 || !mat) throw new Error('Material não encontrado')
  const { data: blob, error: e2 } = await sb.storage.from('materiais').download(mat.storage_path)
  if (e2) throw new Error('Não foi possível baixar o arquivo')
  const buffer = Buffer.from(await blob.arrayBuffer())

  if (mat.tipo === 'application/pdf' || mat.nome.toLowerCase().endsWith('.pdf')) {
    const parser = new PDFParse({ data: buffer })
    const result = await parser.getText()
    return { texto: result.text, nomeArquivo: mat.nome }
  }
  return { texto: buffer.toString('utf-8'), nomeArquivo: mat.nome }
}

app.post('/api/simulados/gerar-ia', authMiddleware, async (req, res) => {
  const { titulo, disciplina_id, material, material_id, num_questoes, estrito } = req.body
  const n = Math.min(Math.max(num_questoes || 5, 3), 15)
  const modoEstrito = estrito !== false // default true — é o modo que resolve o problema real (legislação/normas que mudam e o material ainda usa termos antigos)

  let materialTexto = material
  let nomeArquivo = null
  if (material_id) {
    try {
      const extraido = await extrairTextoMaterial(req.sb, material_id, req.user.id)
      materialTexto = extraido.texto
      nomeArquivo = extraido.nomeArquivo
    } catch (err) {
      return res.status(400).json({ error: `Não foi possível ler esse arquivo: ${err.message}` })
    }
  }

  if (!materialTexto || materialTexto.length < 50) {
    return res.status(400).json({ error: 'Material muito curto (ou PDF sem texto extraível — provavelmente é só imagem escaneada) pra gerar o simulado' })
  }
  const MAX_CHARS = 20000

  const instrucaoEstrito = `REGRA MAIS IMPORTANTE: baseie-se EXCLUSIVAMENTE no texto do material abaixo. Não use nenhum conhecimento próprio sobre o assunto, mesmo que você saiba que a realidade mudou, que uma lei foi revogada, que uma norma foi atualizada ou que existe informação mais recente — o aluno será avaliado pelo que o professor ensinou nesse material, não pela realidade atual. Se o material usa terminologia, nomes ou classificações específicas (ex: nomes de leis, siglas, teorias), mantenha exatamente os mesmos termos do material nas questões e alternativas — nunca troque por um termo mais atual ou "correto" que você conhece. Se uma questão não puder ser respondida só com o conteúdo do material, não a inclua.`
  const instrucaoFlexivel = `Você pode usar seu conhecimento geral pra enriquecer as explicações e dar contexto adicional, mas as questões em si devem ser baseadas principalmente no material abaixo.`

  let geradas
  try {
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 4000,
      messages: [
        {
          role: 'user',
          content: `Com base no material de estudo abaixo${nomeArquivo ? ` (extraído de "${nomeArquivo}")` : ''}, gere ${n} questões de múltipla escolha (4 alternativas cada) em português, nível universitário, cobrindo os pontos mais importantes.

${modoEstrito ? instrucaoEstrito : instrucaoFlexivel}

Responda APENAS com um JSON válido no formato:
{"questoes": [{"enunciado": "...", "alternativas": ["A", "B", "C", "D"], "resposta_correta": 0, "explicacao": "..."}]}

Material:
"""
${materialTexto.slice(0, MAX_CHARS)}
"""`,
        },
      ],
    })
    const text = msg.content.find((c) => c.type === 'text')?.text || ''
    const jsonMatch = text.match(/\{[\s\S]*\}/)
    geradas = JSON.parse(jsonMatch ? jsonMatch[0] : text).questoes
  } catch (err) {
    console.error('Erro ao gerar simulado via IA:', err.message)
    return res.status(502).json({ error: 'Não foi possível gerar o simulado agora. Tente de novo em alguns instantes.' })
  }

  const { data: simulado, error: e1 } = await req.sb
    .from('simulados')
    .insert({ user_id: req.user.id, titulo: titulo || (nomeArquivo ? `Simulado — ${nomeArquivo}` : 'Simulado gerado por IA'), disciplina_id, origem: 'ia', estrito: modoEstrito })
    .select()
    .single()
  if (e1) return res.status(500).json({ error: e1.message })

  const rows = geradas.map((q, i) => ({
    simulado_id: simulado.id,
    enunciado: q.enunciado,
    alternativas: q.alternativas,
    resposta_correta: q.resposta_correta,
    explicacao: q.explicacao || null,
    ordem: i,
  }))
  const { error: e2 } = await req.sb.from('simulado_questoes').insert(rows)
  if (e2) return res.status(500).json({ error: e2.message })

  res.json(simulado)
})

app.post('/api/simulados/:id/tentativa', authMiddleware, async (req, res) => {
  const { respostas } = req.body // array de índices escolhidos, na ordem das questões
  const { data: questoes, error: e1 } = await req.sb.from('simulado_questoes').select('*').eq('simulado_id', req.params.id).order('ordem')
  if (e1) return res.status(500).json({ error: e1.message })

  let acertos = 0
  const detalhe = questoes.map((q, i) => {
    const correta = respostas[i] === q.resposta_correta
    if (correta) acertos++
    return { questao_id: q.id, escolhida: respostas[i], correta, resposta_correta: q.resposta_correta, explicacao: q.explicacao }
  })

  const { data: tentativa, error: e2 } = await req.sb
    .from('simulado_tentativas')
    .insert({ simulado_id: req.params.id, user_id: req.user.id, acertos, total: questoes.length, respostas })
    .select()
    .single()
  if (e2) return res.status(500).json({ error: e2.message })

  res.json({ ...tentativa, detalhe })
})

app.get('/api/simulados/:id/tentativas', authMiddleware, async (req, res) => {
  const { data, error } = await req.sb.from('simulado_tentativas').select('*').eq('simulado_id', req.params.id).order('created_at', { ascending: false })
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

// ===== TUTOR (dúvidas sobre a matéria, baseado no material) =====
app.get('/api/tutor/conversas', authMiddleware, async (req, res) => {
  const { data, error } = await req.sb
    .from('tutor_conversas')
    .select('*, disciplinas(nome, cor), materiais(nome)')
    .order('updated_at', { ascending: false })
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.post('/api/tutor/conversas', authMiddleware, async (req, res) => {
  const { disciplina_id, material_id, estrito, titulo } = req.body
  const { data, error } = await req.sb
    .from('tutor_conversas')
    .insert({ user_id: req.user.id, disciplina_id, material_id, estrito: estrito !== false, titulo: titulo || 'Nova conversa' })
    .select('*, disciplinas(nome, cor), materiais(nome)')
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.delete('/api/tutor/conversas/:id', authMiddleware, async (req, res) => {
  const { error } = await req.sb.from('tutor_conversas').delete().eq('id', req.params.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

app.get('/api/tutor/conversas/:id/mensagens', authMiddleware, async (req, res) => {
  const { data, error } = await req.sb.from('tutor_mensagens').select('*').eq('conversa_id', req.params.id).order('created_at')
  if (error) return res.status(500).json({ error: error.message })
  res.json(data)
})

app.post('/api/tutor/conversas/:id/mensagens', authMiddleware, async (req, res) => {
  const { texto } = req.body
  if (!texto || !texto.trim()) return res.status(400).json({ error: 'Escreva sua dúvida' })

  const { data: conversa, error: ec } = await req.sb.from('tutor_conversas').select('*').eq('id', req.params.id).single()
  if (ec || !conversa) return res.status(404).json({ error: 'Conversa não encontrada' })

  const { data: userMsg, error: e1 } = await req.sb
    .from('tutor_mensagens')
    .insert({ conversa_id: conversa.id, role: 'user', conteudo: texto.trim() })
    .select()
    .single()
  if (e1) return res.status(500).json({ error: e1.message })

  let contextoMaterial = ''
  if (conversa.material_id) {
    try {
      const extraido = await extrairTextoMaterial(req.sb, conversa.material_id, req.user.id)
      contextoMaterial = `\n\nMaterial de referência (extraído de "${extraido.nomeArquivo}"):\n"""\n${extraido.texto.slice(0, 20000)}\n"""`
    } catch (err) {
      console.error('Erro ao extrair material pro tutor:', err.message)
    }
  }

  const { data: historico } = await req.sb.from('tutor_mensagens').select('role, conteudo').eq('conversa_id', conversa.id).order('created_at').limit(40)

  const instrucaoEstrito = `REGRA MAIS IMPORTANTE: explique e responda EXCLUSIVAMENTE com base no material de referência fornecido. Não use conhecimento próprio sobre o assunto, mesmo que você saiba que a realidade mudou ou que existe informação mais atual — o aluno está estudando pelo material que o professor passou e será avaliado por ele, não pela realidade atual. Mantenha a terminologia exata do material. Se a pergunta do aluno não puder ser respondida com o material fornecido, diga claramente que o material não cobre esse ponto, em vez de responder com conhecimento geral.`
  const instrucaoFlexivel = `Priorize o material de referência fornecido, mas pode complementar com conhecimento geral quando ajudar a explicar melhor.`

  const systemPrompt = `Você é um tutor universitário, paciente e didático, explicando a matéria pro aluno em português do Brasil. Use exemplos e linguagem simples sempre que possível.${contextoMaterial ? instrucaoEstrito.length && conversa.estrito ? '\n\n' + instrucaoEstrito : '\n\n' + instrucaoFlexivel : ''}${contextoMaterial}`

  let resposta
  try {
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 1500,
      system: systemPrompt,
      messages: (historico || []).map((m) => ({ role: m.role, content: m.conteudo })),
    })
    resposta = msg.content.find((c) => c.type === 'text')?.text || 'Não consegui gerar uma resposta agora.'
  } catch (err) {
    console.error('Erro no tutor:', err.message)
    return res.status(502).json({ error: 'Não foi possível responder agora. Tente de novo em alguns instantes.' })
  }

  const { data: assistantMsg, error: e2 } = await req.sb
    .from('tutor_mensagens')
    .insert({ conversa_id: conversa.id, role: 'assistant', conteudo: resposta })
    .select()
    .single()
  if (e2) return res.status(500).json({ error: e2.message })

  await req.sb.from('tutor_conversas').update({ updated_at: new Date().toISOString() }).eq('id', conversa.id)

  res.json({ userMsg, assistantMsg })
})

// apaga todos os arquivos do usuário no bucket 'materiais' (estrutura: {user_id}/{disciplina_id}/{arquivo})
async function limparStorageMateriais(sbAdmin, userId) {
  const { data: pastas } = await sbAdmin.storage.from('materiais').list(userId)
  for (const pasta of pastas || []) {
    const { data: arquivos } = await sbAdmin.storage.from('materiais').list(`${userId}/${pasta.name}`)
    if (arquivos?.length) {
      await sbAdmin.storage.from('materiais').remove(arquivos.map((a) => `${userId}/${pasta.name}/${a.name}`))
    }
  }
}

// ---------- EXCLUIR CONTA (exigência Apple Guideline 5.1.1(v) p/ App Store) ----------
// Apaga de verdade: arquivos no Storage, todas as linhas do usuário nas tabelas do app e o
// próprio usuário no Supabase Auth. Precisa da service role key (admin), diferente do resto
// do backend que usa só o JWT do usuário.
app.post('/api/user/excluir-conta', authMiddleware, async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Exclusão de conta indisponível no momento' })
  const userId = req.user.id
  try {
    await limparStorageMateriais(supabaseAdmin, userId)

    const { data: simulados } = await supabaseAdmin.from('simulados').select('id').eq('user_id', userId)
    const simuladoIds = (simulados || []).map((s) => s.id)
    if (simuladoIds.length) await supabaseAdmin.from('simulado_questoes').delete().in('simulado_id', simuladoIds)
    await supabaseAdmin.from('simulado_tentativas').delete().eq('user_id', userId)

    const { data: conversas } = await supabaseAdmin.from('tutor_conversas').select('id').eq('user_id', userId)
    const conversaIds = (conversas || []).map((c) => c.id)
    if (conversaIds.length) await supabaseAdmin.from('tutor_mensagens').delete().in('conversa_id', conversaIds)
    await supabaseAdmin.from('tutor_conversas').delete().eq('user_id', userId)

    await supabaseAdmin.from('simulados').delete().eq('user_id', userId)
    await supabaseAdmin.from('materiais').delete().eq('user_id', userId)
    await supabaseAdmin.from('tarefas').delete().eq('user_id', userId)
    await supabaseAdmin.from('eventos').delete().eq('user_id', userId)
    await supabaseAdmin.from('disciplinas').delete().eq('user_id', userId)
    await supabaseAdmin.from('profiles').delete().eq('id', userId)

    const { error: delAuthErr } = await supabaseAdmin.auth.admin.deleteUser(userId)
    if (delAuthErr) console.warn('[EXCLUIR CONTA] Falha ao apagar usuário Supabase Auth:', delAuthErr.message)

    console.log('[EXCLUIR CONTA] Conta excluída:', userId)
    res.json({ sucesso: true })
  } catch (err) {
    console.error('[EXCLUIR CONTA] Erro:', err.message)
    res.status(500).json({ error: 'Não foi possível excluir a conta agora. Tente de novo em alguns instantes.' })
  }
})

const PORT = process.env.PORT || 3001
app.listen(PORT, () => console.log(`CampusFlow backend rodando na porta ${PORT}`))
