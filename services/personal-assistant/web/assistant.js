const unlock = document.querySelector('#unlock')
const keyInput = document.querySelector('#key')
const session = document.querySelector('#session')
const history = document.querySelector('#history')
const composer = document.querySelector('#composer')
const message = document.querySelector('#message')
const refresh = document.querySelector('#refresh')
const lock = document.querySelector('#lock')
const status = document.querySelector('#status')
let key = ''
let draft

function setLocked() {
  key = ''
  draft = undefined
  message.value = ''
  keyInput.value = ''
  history.replaceChildren()
  unlock.hidden = false
  session.hidden = true
  keyInput.focus()
}

async function request(token, turn) {
  const headers = { Authorization: `Bearer ${token}` }
  const init = { headers, cache: 'no-store', redirect: 'error' }
  if (turn) {
    headers['Content-Type'] = 'application/json'
    init.method = 'POST'
    init.body = JSON.stringify(turn)
  }
  const response = await fetch(new URL('api/turns', location.href), init)
  if (token !== key)
    return
  if (response.status === 401) {
    setLocked()
    throw new Error('访问密钥无效。')
  }
  if (response.status === 429)
    throw new Error('助理正在处理其他消息，请稍后重试。')
  if (!response.ok && (!turn || ![409, 502].includes(response.status)))
    throw new Error('服务暂时不可用。')
  return response.json()
}

function render(turns) {
  const rows = turns.map((turn) => {
    const item = document.createElement('li')
    const label = document.createElement('small')
    label.textContent = turn.channel === 'dingtalk' ? '钉钉单聊' : '网页'
    const question = document.createElement('strong')
    question.textContent = turn.text
    const reply = document.createElement('p')
    reply.textContent = turn.answer ?? ({ pending: '正在处理', failed: '生成失败', unknown: '上次执行中断，结果未知' }[turn.status] ?? '')
    item.append(label, question, reply)
    const sticker = turn.sticker
    if (typeof sticker?.id === 'string' && /^[\w-]{1,32}$/.test(sticker.id)
      && typeof sticker.label === 'string' && sticker.label.trim() && sticker.label.length <= 40) {
      const image = document.createElement('img')
      image.className = 'sticker'
      image.loading = 'lazy'
      image.src = `stickers/${encodeURIComponent(sticker.id)}.gif`
      image.alt = sticker.label
      item.append(image)
    }
    if (turn.delivery === 'unknown') {
      const detail = document.createElement('small')
      detail.textContent = '钉钉投递结果未确认。'
      item.append(detail)
    }
    if (turn.sources.length) {
      const refs = document.createElement('ol')
      refs.className = 'sources'
      for (const source of turn.sources) {
        const entry = document.createElement('li')
        const url = URL.parse(source.url ?? '')
        if (url?.protocol === 'https:') {
          const link = document.createElement('a')
          link.href = url.href
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.textContent = source.title
          entry.append(link)
        }
        else {
          entry.textContent = source.title
        }
        refs.append(entry)
      }
      item.append(refs)
    }
    return item
  })
  if (!rows.length) {
    const empty = document.createElement('li')
    empty.textContent = '还没有对话。你可以发一条消息开始。'
    empty.className = 'empty'
    rows.push(empty)
  }
  history.replaceChildren(...rows)
}

async function load(token) {
  const data = await request(token)
  if (token === key && data)
    render(data.turns)
}

async function run(button, waiting, action) {
  if (button.disabled)
    return
  button.disabled = true
  status.textContent = waiting
  try {
    status.textContent = await action() ?? ''
  }
  catch (error) {
    status.textContent = error instanceof TypeError ? '连接中断，请重试。' : error.message
  }
  finally {
    button.disabled = false
  }
}

unlock.addEventListener('submit', (event) => {
  event.preventDefault()
  void run(unlock.querySelector('button'), '正在验证…', async () => {
    key = keyInput.value.trim()
    keyInput.value = ''
    await load(key)
    unlock.hidden = true
    session.hidden = false
    message.focus()
  })
})

composer.addEventListener('submit', (event) => {
  event.preventDefault()
  const sentText = message.value
  const text = sentText.trim()
  if (!text || !key)
    return
  if (draft?.text !== text)
    draft = { id: crypto.randomUUID(), text }
  const token = key
  void run(composer.querySelector('button'), '正在处理…', async () => {
    const data = await request(token, draft)
    if (token !== key || !data)
      return
    draft = undefined
    if (message.value === sentText)
      message.value = ''
    await load(token)
    return data.turn?.status === 'done' ? '' : '未取得回复，请查看记录。'
  })
})
refresh.addEventListener('click', () => void run(refresh, '正在读取…', () => load(key)))
lock.addEventListener('click', () => {
  setLocked()
  status.textContent = '已锁定。'
})
