// src/app/api/cards/route.ts — GET (listar) e POST (salvar) cards do tenant
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireSession, isSupervisor } from '@/lib/apiAuth'

// GET /api/cards — retorna todos os cards do tenant do usuário logado
export async function GET() {
  const auth = await requireSession()
  if (auth instanceof NextResponse) return auth

  const cards = await prisma.card.findMany({
    where:   { tenantId: auth.user.tenantId },
    orderBy: { sortOrder: 'asc' },
  })

  // Preenche `value` com a última leitura conhecida (tabela Reading, gravada
  // pelo worker MQTT server-side) em vez de 0 fixo — evita o card "zerar" ao
  // reabrir o dashboard, antes de chegar uma mensagem MQTT nova.
  // Uma consulta por card, usando o índice (tenantId, cardId, timestamp):
  // cada uma lê apenas 1 linha. (O `distinct` do Prisma é feito em memória e
  // carregava TODAS as leituras do tenant — milhões de linhas — derrubando o app.)
  const latestValueByCardId = new Map<string, number>()
  await Promise.all(
    cards.map(async c => {
      const last = await prisma.reading.findFirst({
        where:   { tenantId: auth.user.tenantId, cardId: c.id },
        orderBy: { timestamp: 'desc' },
        select:  { value: true },
      })
      if (last) latestValueByCardId.set(c.id, last.value)
    })
  )

  return NextResponse.json(
    cards.map(c => ({ ...c, value: latestValueByCardId.get(c.id) ?? 0 }))
  )
}

// POST /api/cards — substitui todos os cards do tenant (admin/supervisor)
export async function POST(req: NextRequest) {
  const auth = await requireSession()
  if (auth instanceof NextResponse) return auth
  if (!isSupervisor(auth.user.role)) {
    return NextResponse.json({ error: 'Sem permissão' }, { status: 403 })
  }

  const body = await req.json()
  if (!Array.isArray(body)) {
    return NextResponse.json({ error: 'Payload inválido' }, { status: 400 })
  }

  // Substitui todos os cards do tenant em uma transação
  await prisma.$transaction([
    prisma.card.deleteMany({ where: { tenantId: auth.user.tenantId } }),
    prisma.card.createMany({
      data: body.map((c: any, i: number) => ({
        id:           c.id,
        type:         c.type         ?? 'leitura',
        variableName: c.variableName ?? '',
        mqttTopic:    c.mqttTopic    ?? '',
        unit:         c.unit         ?? '',
        icon:         c.icon         ?? 'activity',
        alarmMax:     c.alarmMax     ?? null,
        alarmMin:     c.alarmMin     ?? null,
        row:          c.row          ?? 1,
        col:          c.col          ?? 1,
        commandState: c.commandState ?? false,
        writeValue:   c.writeValue   ?? 0,
        sortOrder:    i,
        tenantId:     auth.user.tenantId,
      })),
    }),
  ])

  // Registra log
  await prisma.log.create({
    data: {
      action:   'CARDS_SAVED',
      detail:   `${body.length} card(s) salvos`,
      tenantId: auth.user.tenantId,
      userId:   auth.user.id,
    },
  })

  return NextResponse.json({ ok: true })
}
