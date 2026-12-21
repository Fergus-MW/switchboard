const byId = id => document.getElementById(id)
const dialog = byId('dialog')
const dialogBody = byId('dialog-body')
const main = byId('main')
const esc = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
const encode = encodeURIComponent

const tabs = {
  agents: { name: 'Agents', one: 'agent', help: 'Issue credentials and choose which other groups each agent can move to.' },
  upstreams: { name: 'Group MCPs', one: 'connection', help: 'Every agent in this group can use these connections.' },
  tasks: { name: 'Tasks', one: 'task', help: 'The group’s work. Agents read and update it with switchboard_tasks and related tools.' },
  topics: { name: 'Topics', one: 'topic', help: 'Inspect the group’s shared topics and recent JSON messages.' },
  locks: { name: 'Locks', one: 'lock', help: 'Resources agents have locked with switchboard_lock_acquire. Locks expire on their own.' },
}

const state = { workspaces: [], workspace: null, group: null, config: null, tab: 'shared', revision: 0 }
let toastTimer
let passwordEnabled = false

async function api(path, { method = 'GET', data } = {}) {
  const response = await fetch('/api' + path, {
    method,
    credentials: 'same-origin',
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const result = await response.json()
  if (!response.ok) {
    if (response.status === 401 && path !== '/session') {
      if (dialog.open) dialog.close()
      showLogin()
    }
    throw new Error(result.error || 'Request failed.')
  }
  return result
}

function notify(message, error = false) {
  const toast = byId('toast')
  toast.textContent = message
  toast.classList.toggle('error', error)
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.hidden = true }, 5000)
}

function showLogin() {
  state.revision++
  state.group = null
  state.workspaces = []
  state.workspace = null
  state.tab = 'shared'
  state.config = null
  main.replaceChildren()
  byId('groups').replaceChildren()
  byId('workspaces').replaceChildren()
  byId('app').hidden = true
  byId('login').hidden = false
  setLoginMode(!passwordEnabled)
}

function setLoginMode(useToken) {
  const node = byId('login-form')
  const { email, password, token } = node.elements
  byId('password-fields').hidden = useToken
  byId('token-field').hidden = !useToken
  email.disabled = password.disabled = useToken
  token.disabled = !useToken
  password.value = token.value = ''
  const toggle = byId('login-method')
  toggle.hidden = !passwordEnabled
  toggle.textContent = useToken ? 'Use email and password' : 'Use admin token'
  byId('login-error').hidden = true
  if (useToken) token.focus()
  else email.focus()
}

function showDashboard() {
  byId('app').hidden = false
  byId('login').hidden = true
}

function workspacePath(id = state.workspace.id) {
  return '/workspaces/' + encode(id)
}

function groupPath(id = state.group.id, workspace = state.workspace.id) {
  return workspacePath(workspace) + '/groups/' + encode(id)
}

function itemPath(section, id) {
  const path = section === 'shared' ? workspacePath() + '/upstreams' : groupPath() + '/' + section
  return path + (id === undefined ? '' : '/' + encode(id))
}

async function refresh(selectedWorkspace = state.workspace?.id, selectedGroup = state.group?.id) {
  const revision = ++state.revision
  const [workspaceList, config] = await Promise.all([api('/workspaces'), api('/settings')])
  const workspaces = workspaceList.workspaces
  const id = workspaces.some(item => item.id === selectedWorkspace) ? selectedWorkspace : workspaces[0]?.id
  const workspace = id ? await api(workspacePath(id)) : null
  const groups = workspace?.groups ?? []
  const groupId = groups.some(item => item.id === selectedGroup) ? selectedGroup : groups[0]?.id
  const group = groupId ? await api(groupPath(groupId, id)) : null
  if (revision !== state.revision) return
  Object.assign(state, { workspaces, workspace, group, config })
  if (!group) state.tab = 'shared'
  showDashboard()
  render()
}

function button(text, action, options = {}) {
  const { id, css = 'ghost' } = options
  return `<button type="button" class="${css}" data-action="${action}"${id === undefined ? '' : ` data-id="${esc(id)}"`}>${esc(text)}</button>`
}

function navItems(items, active, action) {
  return items.map(item => `
    <button type="button" class="group-nav" data-action="${action}" data-id="${esc(item.id)}" aria-current="${item.id === active}">
      <span class="group-mark" aria-hidden="true">${esc(item.label.slice(0, 1).toUpperCase())}</span><span>${esc(item.label)}</span>
    </button>`).join('')
}

function render() {
  const { workspaces, workspace, group, config, tab } = state
  const shared = tab === 'shared'
  byId('breadcrumb').textContent = workspace ? workspace.label + (shared ? '' : ' / ' + group.label) : 'Overview'
  byId('workspaces').innerHTML = navItems(workspaces, workspace?.id, 'workspace')
  byId('workspace-navigation').hidden = !workspace
  byId('workspace-navigation').querySelector('.workspace-mcps').setAttribute('aria-current', String(shared))
  byId('groups').innerHTML = navItems(workspace?.groups ?? [], shared ? null : group?.id, 'group')
  if (!workspace) {
    main.innerHTML = `<section class="panel empty intro">
      <div class="empty-mark" aria-hidden="true">⌘</div>
      <h1>Create your first workspace</h1><p>A workspace holds shared MCP connections and the groups that use them.</p>
      ${button('New workspace', 'new-workspace', { css: 'primary' })}
    </section>`
    return
  }
  const owner = shared ? workspace : group
  main.innerHTML = `
    <section class="page-header">
      <div><h1>${esc(owner.label)}</h1><p class="mono">${esc(owner.id)}</p></div>
      ${button(shared ? 'Workspace settings' : 'Group settings', shared ? 'edit-workspace' : 'edit-group', { css: 'secondary' })}
    </section>
    <div class="endpoint">
      <div class="endpoint-main">
        <div class="endpoint-mark" aria-hidden="true">⇄</div>
        <div><strong>MCP endpoint</strong><code>${esc(config.endpoint)}</code></div>
      </div>
      ${button('Copy URL', 'copy-endpoint', { css: 'secondary' })}
    </div>
    ${shared ? `<section aria-labelledby="section-title">
      <div class="section-head"><div><h2 id="section-title">Workspace MCPs</h2><p>Enabled connections are available to every agent in this workspace.</p></div>
        <div class="section-actions">${button('Connector library', 'library', { css: 'primary' })}
          ${button('Add manually', 'new-shared', { css: 'secondary' })}</div>
      </div>
      ${renderSection(workspace, 'shared')}
      ${workspace.groups.length ? '' : `<div class="workspace-empty-groups"><p>Add a group to configure its agents, connections, and topics.</p>${button('+ Add group', 'new-group', { css: 'secondary' })}</div>`}
    </section>` : `<nav class="tabs" aria-label="Group sections">
      ${Object.entries(tabs).map(([id, item]) => `<button type="button" data-action="tab" data-id="${id}"${tab === id ? ' aria-current="page"' : ''}>${item.name} <span class="count">${group[id].length}</span></button>`).join('')}
    </nav>
    <section aria-labelledby="section-title">
      <div class="section-head"><div><h2 id="section-title">${tabs[tab].name}</h2><p>${tabs[tab].help}</p></div>
        ${tab === 'upstreams' ? `<div class="section-actions">${button('Connector library', 'library', { css: 'primary' })}
          ${button('Add manually', 'new-upstreams', { css: 'secondary' })}</div>` :
      tab === 'locks' ? '' : button('+ Add ' + tabs[tab].one, 'new-' + tab, { css: 'primary' })}
      </div>
      ${renderSection(group, tab)}
    </section>`}`
}

function renderSection(group, tab) {
  const items = group[tab === 'shared' ? 'upstreams' : tab]
  if (!items.length) {
    const detail = {
      agents: 'Create an agent to issue an MCP credential for this group.',
      upstreams: 'Add an MCP connection for this group.',
      shared: 'Add an MCP connection for every group in this workspace.',
      topics: 'Create a topic here or call switchboard_create_topic from an agent.',
      locks: 'Agents take locks with switchboard_lock_acquire before changing shared resources.',
      tasks: 'Add a task here or call switchboard_task_create from an agent.',
    }[tab]
    return `<div class="panel empty"><div class="empty-mark" aria-hidden="true">${({ agents: '◎', upstreams: '⇄', shared: '⇄', topics: '#', locks: '⊘', tasks: '☐' })[tab]}</div>
      <h3>No ${tab === 'shared' ? 'workspace connections' : tabs[tab].name.toLowerCase()} yet</h3><p>${detail}</p></div>`
  }
  const titles = {
    agents: ['Agent'],
    upstreams: ['Connection', 'Transport', 'Status'],
    shared: ['Connection', 'Transport', 'Status'],
    topics: ['Topic', 'Latest sequence'],
    locks: ['Resource', 'Held by', 'Expires'],
    tasks: ['Task', 'Status', 'Assignee'],
  }
  return `<div class="panel table-wrap"><table>
    <thead><tr>${titles[tab].map(title => `<th scope="col">${title}</th>`).join('')}<th scope="col" class="row-actions">Actions</th></tr></thead>
    <tbody>${items.map(item => renderRow(group, tab, item)).join('')}</tbody>
  </table></div>`
}

const taskStatuses = { backlog: 'Backlog', todo: 'Todo', in_progress: 'In progress', in_review: 'In review', done: 'Done', canceled: 'Canceled' }
const taskPriorities = { none: 'No priority', urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' }
const taskId = number => state.group.id.toUpperCase() + '-' + number

function renderRow(group, tab, item) {
  if (tab === 'tasks') return `<tr>
    <td><span class="item-name"><span class="mono">${esc(taskId(item.number))}</span> ${esc(item.title)}</span>
      <span class="item-detail">${esc([item.priority !== 'none' && taskPriorities[item.priority], ...item.labels].filter(Boolean).join(' · '))}</span></td>
    <td>${esc(taskStatuses[item.status] ?? item.status)}</td><td>${esc(item.assignee ?? '—')}</td>
    <td class="row-actions">${button('Open', 'task', { id: String(item.number) })}</td></tr>`
  if (tab === 'locks') return `<tr>
    <td><span class="item-name mono">${esc(item.resource)}</span><span class="item-detail">${esc(item.reason)}</span></td>
    <td>${esc(item.holder)}<span class="item-detail">since ${esc(new Date(item.acquiredAt).toLocaleString())}</span></td>
    <td>${esc(new Date(item.expiresAt).toLocaleString())}</td>
    <td class="row-actions">${button('Release', 'release-lock', { id: item.resource })}</td></tr>`
  if (tab === 'topics') return `<tr>
    <td><span class="item-name mono">${esc(item.name)}</span><span class="item-detail">${esc(item.description)}</span></td>
    <td class="mono">${esc(item.sequence)}</td><td class="row-actions">${button('Messages', 'topic', { id: item.name })}</td></tr>`
  const account = item.account ? `<span class="item-detail">Signed in as ${esc(item.account)}</span>` : ''
  const identity = `<td><span class="item-name">${esc(item.label)}</span><code class="item-detail">${esc(item.id)}</code>${account}</td>`
  const edit = button('Edit', 'edit-' + tab, { id: item.id })
  if (tab === 'agents') {
    return `<tr>${identity}
      <td class="row-actions">${edit}${button('Group access', 'group-access', { id: item.id })}${button('Rotate key', 'rotate', { id: item.id })}</td></tr>`
  }
  const transport = { http: 'Streamable HTTP', sse: 'Legacy SSE', stdio: 'Stdio' }
  return `<tr>${identity}
    <td>${transport[item.transport]}<span class="item-detail mono">${esc(item.url || item.command)}</span></td>
    <td><span class="status${item.enabled ? ' enabled' : ''}">${item.enabled ? 'Enabled' : 'Disabled'}</span></td>
    <td class="row-actions">${item.oauth ? button('Reconnect', 'reconnect-' + tab, { id: item.id }) : ''}
      ${edit}${button('Test', 'test-' + tab, { id: item.id })}</td></tr>`
}

function showDialog(title, html) {
  byId('dialog-title').textContent = title
  dialogBody.innerHTML = html
  if (!dialog.open) dialog.showModal()
}

function form(title, fields, onSubmit, { submitText = 'Save', remove } = {}) {
  const removeButton = remove ? button('Delete', 'delete-item', { css: 'ghost danger' }) : ''
  showDialog(title, `<form class="form">${fields}
    <p class="form-error" role="alert" hidden></p>
    <div class="form-actions">${removeButton}${button('Cancel', 'dismiss')}<button type="submit" class="primary">${submitText}</button></div>
  </form>`)
  const node = dialogBody.querySelector('form')
  const error = node.querySelector('.form-error')
  const submit = node.querySelector('[type="submit"]')
  node.addEventListener('submit', async event => {
    event.preventDefault()
    error.hidden = true
    submit.disabled = true
    try {
      await onSubmit(new FormData(node))
    } catch (failure) {
      error.textContent = failure.message
      error.hidden = false
    } finally {
      submit.disabled = false
    }
  })
  if (remove) node.querySelector('[data-action="delete-item"]').addEventListener('click', remove)
  const labelInput = node.elements.label
  const idInput = node.elements.id
  if (labelInput && idInput) {
    let manual = false
    idInput.addEventListener('input', () => { manual = true })
    labelInput.addEventListener('input', () => {
      if (!manual) idInput.value = labelInput.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-$/g, '').slice(0, 24)
    })
  }
  return node
}

function confirm(title, detail, action, submitText) {
  form(title, `<p>${esc(detail)}</p>`, action, { submitText })
}

async function showGroupAccess(path, label) {
  const { groups } = await api(path)
  showDialog('Group access for ' + label, `<div class="dialog-copy">
    <p>Choose which groups the agent can move to with switchboard_switch_group.</p>
    ${groups.map(group => `<section class="dialog-entry">
      <strong>${esc(group.label)} <code>${esc(group.id)}</code></strong>
      <form class="form" data-group-access="${esc(group.id)}">
        <div class="form-actions">${group.granted ?
          '<button type="submit" class="ghost danger" value="revoke">Revoke</button>' :
          '<button type="submit" class="secondary" value="grant">Grant access</button>'}</div>
      </form>
    </section>`).join('') || '<p>Add another group to this workspace to grant access.</p>'}
  </div>`)
  dialogBody.querySelectorAll('form[data-group-access]').forEach(node => {
    node.addEventListener('submit', async event => {
      event.preventDefault()
      const button = event.submitter
      const revoke = button?.value === 'revoke'
      const buttons = node.querySelectorAll('button')
      buttons.forEach(item => { item.disabled = true })
      try {
        await api(path + '/' + encode(node.dataset.groupAccess), { method: revoke ? 'DELETE' : 'PUT' })
        if (node.isConnected) await showGroupAccess(path, label)
        notify(revoke ? 'Group access revoked.' : 'Group access saved.')
      } catch (error) {
        notify(error.message, true)
      } finally {
        buttons.forEach(item => { item.disabled = false })
      }
    })
  })
}

function identityFields(item) {
  return `<label>Name<input name="label" maxlength="100" value="${esc(item?.label)}" required autofocus></label>
    ${item ? '' : '<label>ID<input name="id" maxlength="24" pattern="[a-z][a-z0-9\\-]{0,23}" required><small class="help">Lowercase letters, digits, and hyphens. Starts with a letter.</small></label>'}`
}

function editWorkspace(item) {
  const path = item ? workspacePath(item.id) : '/workspaces'
  form(item ? 'Workspace settings' : 'New workspace', identityFields(item), async data => {
    const workspace = await api(path, { method: item ? 'PATCH' : 'POST', data: Object.fromEntries(data) })
    state.tab = 'shared'
    dialog.close()
    await refresh(workspace.id, null)
  }, {
    submitText: item ? 'Save' : 'Create workspace',
    remove: item ? () => confirm('Delete ' + item.label, 'This permanently deletes the workspace, its connections, groups, agents, and topic history.', async () => {
      await api(path, { method: 'DELETE' })
      state.tab = 'shared'
      dialog.close()
      await refresh()
    }, 'Delete workspace') : undefined,
  })
}

function editGroup(item) {
  const workspace = state.workspace.id
  const path = item ? groupPath(item.id) : workspacePath() + '/groups'
  form(item ? 'Group settings' : 'New group', identityFields(item), async data => {
    const group = await api(path, { method: item ? 'PATCH' : 'POST', data: Object.fromEntries(data) })
    if (!item) state.tab = 'agents'
    dialog.close()
    await refresh(workspace, group.id)
  }, {
    submitText: item ? 'Save' : 'Create group',
    remove: item ? () => confirm('Delete ' + item.label, 'This permanently deletes the group’s agents, connections, topics, and messages.', async () => {
      await api(path, { method: 'DELETE' })
      state.tab = 'shared'
      dialog.close()
      await refresh(workspace, null)
    }, 'Delete group') : undefined,
  })
}

function upstreamFields(item) {
  const type = item?.transport ?? 'http'
  const headers = item?.headerNames?.length ? 'Stored headers: ' + item.headerNames.join(', ') + '. ' : ''
  return `
    <label>Transport<select name="transport">
      ${[['http', 'Streamable HTTP'], ['sse', 'Legacy SSE'], ['stdio', 'Stdio']].map(([key, value]) =>
        `<option value="${key}"${type === key ? ' selected' : ''}>${value}</option>`).join('')}
    </select></label>
    <div id="remote-options" class="form">
      <label>Endpoint URL<input name="url" type="url" placeholder="https://example.com/mcp" value="${esc(item?.url)}"></label>
      <label>Request headers (JSON)<textarea name="headers" placeholder='{"Authorization":"Bearer …"}' autocomplete="off" spellcheck="false"></textarea>
        <small class="help">${esc(headers)}Leave blank to keep existing headers for the same URL. Use {} to clear them.</small></label>
    </div>
    <div id="stdio-options" class="form">
      <label>Command alias<select name="command">
        <option value="">Select a configured command</option>${state.config.commands.map(command => `<option value="${esc(command)}"${command === item?.command ? ' selected' : ''}>${esc(command)}</option>`).join('')}
      </select></label>
      ${state.config.commands.length ? '' : '<p class="help">Set STDIO_CONFIG in the deployment to make command aliases available.</p>'}
    </div>
    <label class="check"><input name="enabled" type="checkbox"${item?.enabled === false ? '' : ' checked'}>Enabled</label>`
}

function editSection(section, item) {
  const group = state.group
  const workspace = state.workspace.id
  const connection = section === 'upstreams' || section === 'shared'
  const singular = section === 'shared' ? 'workspace connection' :
    section === 'upstreams' ? 'group connection' : tabs[section].one
  let fields = identityFields(item)
  if (connection) fields += upstreamFields(item)
  const path = itemPath(section, item?.id)
  const node = form((item ? 'Edit ' : 'Add ') + singular, fields, async data => {
    const payload = { label: data.get('label') }
    if (!item) payload.id = data.get('id')
    if (connection) {
      payload.transport = data.get('transport')
      payload.enabled = data.has('enabled')
      if (payload.transport === 'stdio') payload.command = data.get('command')
      else {
        payload.url = data.get('url').trim()
        const headers = data.get('headers').trim()
        if (headers) {
          try { payload.headers = JSON.parse(headers) }
          catch { throw new Error('Enter request headers as a JSON object.') }
        }
      }
    }
    const result = await api(path, { method: item ? 'PUT' : 'POST', data: payload })
    if (result.token) showCredential(result)
    else dialog.close()
    await refresh(workspace, group?.id)
    if (!result.token) notify(item ? 'Changes saved.' : `Added ${singular}.`)
  }, {
    submitText: item ? 'Save' : 'Add ' + singular,
    remove: item ? () => confirm('Delete ' + item.label,
      section === 'agents' ? 'This revokes the agent’s credential and closes its MCP sessions.' : `This removes the ${singular} from the ${section === 'shared' ? 'workspace' : 'group'}.`,
      async () => {
        await api(path, { method: 'DELETE' })
        dialog.close()
        await refresh(workspace, group?.id)
      }, 'Delete ' + singular) : undefined,
  })
  if (connection) {
    const update = () => {
      const stdio = node.elements.transport.value === 'stdio'
      byId('remote-options').hidden = stdio
      byId('stdio-options').hidden = !stdio
      node.elements.url.required = !stdio
      node.elements.command.required = stdio
    }
    node.elements.transport.addEventListener('change', update)
    update()
  }
}

function showCredential(agent) {
  showDialog('Agent credential', `<div class="dialog-copy">
    <p>Copy this key now. It is shown once. Use it as the bearer token for ${esc(agent.label)}.</p>
    <input class="secret mono" type="text" readonly id="new-secret" aria-label="Agent bearer token" value="${esc(agent.token)}">
    <div class="form-actions">${button('Done', 'dismiss')}${button('Copy key', 'copy-secret', { css: 'primary' })}</div>
  </div>`)
  byId('new-secret').focus()
  byId('new-secret').select()
}

async function taskForm(number) {
  const item = number ? await api(itemPath('tasks', number)) : null
  const options = (values, current) => Object.entries(values).map(([key, name]) =>
    `<option value="${key}"${key === current ? ' selected' : ''}>${name}</option>`).join('')
  const comments = item?.comments.map(comment => `<li><strong>${esc(comment.author)}</strong>
    <span class="item-detail">${esc(new Date(comment.createdAt).toLocaleString())}</span><p>${esc(comment.body)}</p></li>`).join('')
  form(item ? taskId(item.number) : 'Add task', `<label>Title<input name="title" maxlength="200" required value="${esc(item?.title)}"></label>
    <label>Description<textarea name="description" maxlength="20000" rows="5">${esc(item?.description)}</textarea></label>
    <label>Status<select name="status">${options(taskStatuses, item?.status ?? 'todo')}</select></label>
    <label>Priority<select name="priority">${options(taskPriorities, item?.priority ?? 'none')}</select></label>
    <label>Assignee<input name="assignee" maxlength="100" placeholder="agent, agent/name or person" value="${esc(item?.assignee)}"></label>
    <label>Labels<input name="labels" placeholder="comma, separated" value="${esc(item?.labels.join(', '))}"></label>
    ${item ? `<p class="help">Created by ${esc(item.createdBy)} ${esc(new Date(item.createdAt).toLocaleString())}</p>
      ${comments ? `<ul class="comments">${comments}</ul>` : ''}
      <label>Add comment<textarea name="comment" maxlength="10000" rows="3"></textarea></label>` : ''}`, async data => {
    const payload = {
      title: data.get('title'), description: data.get('description'), status: data.get('status'), priority: data.get('priority'),
      assignee: data.get('assignee').trim() || null,
      labels: data.get('labels').split(',').map(text => text.trim()).filter(Boolean),
    }
    if (item && data.get('comment').trim()) payload.comment = data.get('comment')
    await api(itemPath('tasks', number), { method: item ? 'PATCH' : 'POST', data: payload })
    dialog.close()
    await refresh()
  }, { submitText: item ? 'Save' : 'Create task' })
}

function addTopic() {
  form('Add topic', `<label>Topic path<input name="topic" placeholder="/jobs/ready" maxlength="128" required autofocus></label>
    <label>Description<textarea name="description" maxlength="500"></textarea></label>`, async data => {
    await api(itemPath('topics'), { method: 'POST', data: Object.fromEntries(data) })
    dialog.close()
    await refresh()
  }, { submitText: 'Create topic' })
}

async function showTopic(topic) {
  const entry = await api(itemPath('topics') + '?name=' + encode(topic))
  const messages = entry.messages.slice().reverse()
  showDialog(topic, `<div class="dialog-copy">
    ${entry.description ? `<p>${esc(entry.description)}</p>` : ''}
    <p>Latest sequence <code>${esc(entry.latestSequence)}</code>. Up to ${state.config.retention} messages retained.</p>
    ${messages.length ? '<div class="message-list">' + messages.map(message => `<article class="message">
      <small>#${esc(message.sequence)} · ${esc(message.publisher)} · ${esc(new Date(message.published_at).toLocaleString())}</small>
      <pre>${esc(JSON.stringify(message.payload, null, 2))}</pre></article>`).join('') + '</div>' : '<p>No messages yet.</p>'}
    <div class="form-actions">${button('Refresh messages', 'topic', { id: topic, css: 'secondary' })}</div></div>`)
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value)
    notify('Copied to clipboard.')
  } catch {
    throw new Error('Clipboard access is unavailable. Select and copy the text manually.')
  }
}

const authNames = { oauth: 'OAuth', headers: 'API credentials', none: 'Open access', discover: 'Authentication varies' }
const library = { records: [], query: '', auth: '', offset: 0, revision: 0, callback: null }

function targetSection() {
  return state.tab === 'shared' ? 'shared' : 'upstreams'
}

function rememberOAuthLocation() {
  sessionStorage.setItem('switchboard-oauth-location', JSON.stringify({
    workspace: state.workspace.id, group: state.group?.id, tab: state.tab,
  }))
}

async function installConnector(item, payload) {
  const section = targetSection()
  const result = await api(itemPath(section) + '/install', { method: 'POST', data: { entry: item.id, ...payload } })
  if (result.authorizeUrl) {
    rememberOAuthLocation()
    window.location.assign(result.authorizeUrl)
    return
  }
  dialog.close()
  await refresh()
  notify('Added ' + item.title + '.')
}

function availableAlias(item) {
  const names = (targetSection() === 'shared' ? state.workspace.upstreams : state.group.upstreams).map(entry => entry.id)
  const taken = new Set(names)
  for (let number = 2, candidate = item.alias; ; number++) {
    if (!taken.has(candidate)) return candidate
    const suffix = '-' + number
    candidate = item.alias.slice(0, 24 - suffix.length).replace(/-$/, '') + suffix
  }
}

function connectorOptions(item) {
  const mayOAuth = item.auth !== 'headers' && item.auth !== 'none'
  const shown = item.headers.map(header => header.name).join(', ')
  form('Configure ' + item.title, `
    <p class="mono connector-address">${esc(item.url)}</p>
    <label>Connection ID<input name="id" value="${esc(availableAlias(item))}" maxlength="24" required></label>
    ${item.auth === 'discover' ? `<label>Authentication<select name="mode">
      <option value="oauth">OAuth</option><option value="headers">API credentials</option><option value="none">Open access</option>
    </select></label>` : ''}
    ${mayOAuth ? `<p>OAuth callback <code>${esc(library.callback ?? 'Unavailable on this origin')}</code></p>
      <details><summary>Use a registered OAuth client</summary><div class="form">
        <label>Issuer URL<input name="issuer" type="url" placeholder="https://auth.example.com"></label>
        <label>Client ID<input name="client_id" autocomplete="off"></label>
        <label>Client secret<input name="client_secret" type="password" autocomplete="new-password"></label>
      </div></details>` : ''}
    ${item.token ? `<label>${esc(item.token.label)}<input name="token" type="password" required autocomplete="off"></label>
      <label>Account<input name="account" required maxlength="200" placeholder="you@company.com" autocomplete="off">
        <small class="help">The ${esc(item.title)} account that owns this token, so agents know whose it is.</small></label>` :
      item.auth === 'headers' || item.auth === 'discover' ? `<label>Request headers (JSON)<textarea name="headers" ${item.auth === 'headers' ? 'required' : ''}
      placeholder='{"Authorization":"Bearer …"}' autocomplete="off" spellcheck="false"></textarea>
      ${shown ? `<small class="help">Advertised headers ${esc(shown)}</small>` : ''}</label>` : ''}
  `, async data => {
    const payload = { id: data.get('id'), authorize: item.auth === 'discover' ? data.get('mode') === 'oauth' : mayOAuth }
    if (item.token) Object.assign(payload, { headers: { [item.token.header]: data.get('token').trim() }, account: data.get('account') })
    else if (data.get('headers')) {
      try { payload.headers = JSON.parse(data.get('headers')) }
      catch { throw new Error('Enter request headers as a JSON object.') }
    }
    if (data.get('client_id') || data.get('issuer') || data.get('client_secret')) {
      if (!data.get('client_id') || !data.get('issuer')) throw new Error('Enter the issuer URL and client ID.')
      payload.client = { issuer: data.get('issuer'), client_id: data.get('client_id'), client_secret: data.get('client_secret') || undefined }
    }
    await installConnector(item, payload)
  }, { submitText: mayOAuth ? 'Connect with OAuth' : 'Add connection' })
}

function showLibrary() {
  Object.assign(library, { query: '', auth: '', offset: 0 })
  const scope = targetSection() === 'shared' ? 'workspace' : 'group'
  showDialog('Connector library', `<p class="help">Add a connector to this ${scope}.</p>
    <div class="library-controls">
      <label>Search<input type="search" id="connector-search" maxlength="200" placeholder="Search apps and providers"></label>
      <label>Authentication<select id="connector-auth"><option value="">All</option>
        ${Object.entries(authNames).map(([key, name]) => `<option value="${key}">${name}</option>`).join('')}
      </select></label>
    </div>
    <div id="connector-results" aria-live="polite"></div>`)
  byId('connector-search').addEventListener('input', event => {
    library.query = event.target.value
    library.offset = 0
    void refreshLibrary()
  })
  byId('connector-auth').addEventListener('change', event => {
    library.auth = event.target.value
    library.offset = 0
    void refreshLibrary()
  })
  byId('connector-search').focus()
  return refreshLibrary()
}

async function refreshLibrary() {
  const revision = ++library.revision
  const controls = new URLSearchParams({ q: library.query, auth: library.auth, offset: String(library.offset) })
  try {
    const result = await api('/connectors?' + controls)
    const pane = byId('connector-results')
    if (!pane || revision !== library.revision) return
    library.records = result.entries
    library.callback = result.oauthCallback
    pane.innerHTML = `<p class="help">${result.matching} of ${result.total} connectors</p>
      <div class="connector-list">${result.entries.map(item => `<article class="connector-entry">
        <div><strong>${esc(item.title)}</strong><small>${authNames[item.auth]} · ${esc(new URL(item.url).hostname)}</small>
        <p>${esc(item.description)}</p></div>
        <div class="section-actions">
          ${item.auth === 'headers' ? '' : button('Options', 'connector-options', { id: item.id })}
          ${button(item.auth === 'none' ? 'Add' : item.auth === 'headers' ? 'Configure' : 'Connect', 'connector-install', { id: item.id, css: 'secondary' })}
        </div></article>`).join('')}</div>
      <div class="form-actions">${library.offset ? button('Previous', 'connector-previous') : ''}
      ${library.offset + result.entries.length < result.matching ? button('Next', 'connector-next') : ''}</div>`
  } catch (error) {
    if (revision === library.revision && byId('connector-results')) byId('connector-results').textContent = error.message
  }
}

async function finishOAuthReturn() {
  const result = new URLSearchParams(location.hash.slice(1)).get('oauth')
  if (!result) return false
  const saved = sessionStorage.getItem('switchboard-oauth-location')
  sessionStorage.removeItem('switchboard-oauth-location')
  history.replaceState(null, '', location.pathname + location.search)
  const selection = saved ? JSON.parse(saved) : {}
  state.tab = selection.tab === 'upstreams' ? 'upstreams' : 'shared'
  await refresh(selection.workspace, selection.group)
  notify(result === 'connected' ? 'OAuth account connected.' : result === 'cancelled' ?
    'Connector authorization was cancelled.' : 'Authorization could not be completed. Check the provider’s callback settings and try again.', result === 'failed')
  return true
}

async function action(id, record) {
  if (id === 'release-lock') {
    return confirm('Release ' + record, 'The holding agent may still be making changes. Release only a lock that is stuck.', async () => {
      await api(itemPath('locks', record), { method: 'DELETE' })
      await refresh()
    }, 'Release lock')
  }
  if (id === 'toggle-login') return setLoginMode(!byId('password-fields').hidden)
  if (id === 'admin-login') {
    const { email } = await api('/admin-login')
    form('Sign-in settings', `
      <label>Email address<input name="email" type="email" required maxlength="254" autocomplete="username" value="${esc(email)}"></label>
      <label>New password<input name="password" type="password" required minlength="12" maxlength="256" autocomplete="new-password">
        <small class="help">Enter at least 12 characters.</small>
      </label>
      <label>Confirm password<input name="confirmation" type="password" required maxlength="256" autocomplete="new-password"></label>
      <label>Admin token<input name="token" type="password" required maxlength="512" autocomplete="off">
        <small class="help">Enter your admin token to update the dashboard login.</small>
      </label>`, async data => {
      const { confirmation, ...credentials } = Object.fromEntries(data)
      if (credentials.password !== confirmation) throw new Error('Passwords must match.')
      await api('/admin-login', { method: 'PUT', data: credentials })
      passwordEnabled = true
      dialog.close()
      notify('Email sign-in saved.')
    })
    return
  }
  if (id === 'library') return showLibrary()
  if (id === 'group-access') {
    const agent = state.group.agents.find(item => item.id === record)
    return showGroupAccess(itemPath('agents', record) + '/group-access', agent.label)
  }
  if (id === 'connector-previous' || id === 'connector-next') {
    library.offset += id === 'connector-next' ? 24 : -24
    return refreshLibrary()
  }
  if (id === 'connector-install' || id === 'connector-options') {
    const item = library.records.find(item => item.id === record)
    if (!item) return
    if (id === 'connector-options' || item.auth === 'headers') return connectorOptions(item)
    return installConnector(item, { id: availableAlias(item), authorize: item.auth !== 'none' })
  }
  if (id === 'reconnect-shared' || id === 'reconnect-upstreams') {
    const path = itemPath(id.slice(10), record) + '/authorize'
    const result = await api(path, { method: 'POST', data: {} })
    rememberOAuthLocation()
    window.location.assign(result.authorizeUrl)
    return
  }
  if (id === 'refresh') return refresh()
  if (id === 'workspace') {
    state.tab = 'shared'
    return refresh(record, null)
  }
  if (id === 'workspace-upstreams') {
    state.tab = 'shared'
    render()
    return
  }
  if (id === 'group') {
    state.tab = 'agents'
    return refresh(state.workspace.id, record)
  }
  if (id === 'tab') {
    state.tab = record
    render()
    main.querySelector('[aria-current="page"]')?.focus()
    return
  }
  if (id === 'logout') {
    await api('/session', { method: 'DELETE' })
    showLogin()
    return
  }
  if (id === 'dismiss') return dialog.close()
  if (id === 'new-workspace') return editWorkspace()
  if (id === 'edit-workspace') return editWorkspace(state.workspace)
  if (id === 'new-group') return editGroup()
  if (id === 'edit-group') return editGroup(state.group)
  if (id === 'copy-endpoint') return copy(state.config.endpoint)
  if (id === 'copy-secret') return copy(byId('new-secret').value)
  if (id === 'new-topics') return addTopic()
  if (id === 'new-tasks') return taskForm()
  if (id === 'task') return taskForm(record)
  if (id === 'topic') return showTopic(record)
  if (id === 'test-upstreams' || id === 'test-shared') {
    const result = await api(itemPath(id.slice(5), record) + '/test', { method: 'POST' })
    notify('Connected to ' + (result.server?.name || record) + '.')
    return
  }
  if (id === 'rotate') {
    const item = state.group.agents.find(agent => agent.id === record)
    return confirm('Rotate key for ' + item.label, 'The current key will be revoked. Update the agent connection with the new key.', async () => {
      showCredential(await api(itemPath('agents', record) + '/rotate', { method: 'POST' }))
    }, 'Rotate key')
  }
  const [verb, section] = id.split('-')
  if (section === 'shared') {
    if (verb === 'new') return editSection(section)
    if (verb === 'edit') return editSection(section, state.workspace.upstreams.find(item => item.id === record))
  }
  if (Object.hasOwn(tabs, section)) {
    if (verb === 'new') return editSection(section)
    if (verb === 'edit') return editSection(section, state.group[section].find(item => item.id === record))
  }
}

document.addEventListener('click', event => {
  const target = event.target.closest('button[data-action]')
  if (!target) return
  const id = target.dataset.action
  if (id.startsWith('test-') || id.startsWith('reconnect-') || id === 'connector-install') target.disabled = true
  void action(id, target.dataset.id).catch(error => notify(error.message, true)).finally(() => {
    if (id.startsWith('test-') || id.startsWith('reconnect-') || id === 'connector-install') target.disabled = false
  })
})

dialog.addEventListener('close', () => { dialogBody.replaceChildren() })

byId('login-form').addEventListener('submit', async event => {
  event.preventDefault()
  const node = event.currentTarget
  const error = byId('login-error')
  const submit = node.querySelector('[type="submit"]')
  submit.disabled = true
  error.hidden = true
  try {
    await api('/session', { method: 'POST', data: Object.fromEntries(new FormData(node)) })
    node.reset()
    await refresh()
  } catch (failure) {
    error.textContent = failure.message
    error.hidden = false
  } finally {
    submit.disabled = false
  }
})

try {
  const session = await api('/session')
  passwordEnabled = session.passwordEnabled
  if (session.authenticated) {
    if (!await finishOAuthReturn()) await refresh()
  } else showLogin()
} catch (error) {
  showLogin()
  notify(error.message, true)
}
