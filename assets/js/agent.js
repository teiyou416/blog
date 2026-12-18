/* Terminal-style agent on the homepage (markup: _includes/widgets/agent_terminal.html).
   Slash commands are answered locally from the embedded JSON; anything else is sent
   to the backend in agent/ and streamed back. All output is built with DOM nodes and
   textContent, never innerHTML, because it includes model output and visitor input. */
(function () {
    'use strict';

    var root = document.getElementById('agent');
    if (!root) return;

    var data = JSON.parse(root.querySelector('.agent-data').textContent);
    var S = data.strings;
    var endpoint = root.dataset.endpoint;
    var lang = root.dataset.lang;
    var maxInput = Number(root.dataset.maxInput) || 500;
    // The backend accepts at most 20 messages, the last one being the new question.
    var MAX_HISTORY = 18;

    var screen = root.querySelector('.agent-screen');
    var log = root.querySelector('.agent-log');
    var menu = root.querySelector('.agent-menu');
    var form = root.querySelector('.agent-prompt');
    var input = root.querySelector('.agent-input');
    var welcome = root.querySelector('.agent-welcome').cloneNode(true);

    var messages = [];      // conversation sent to the backend: {role, text}
    var inputHistory = [];  // what the visitor typed, for the arrow keys
    var historyIndex = -1;
    var draft = '';
    var controller = null;  // AbortController of the request in flight
    var menuIndex = 0;
    var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    var COMMANDS = [
        {name: '/help', description: S.cmd_help, run: showHelp},
        {name: '/projects', description: S.cmd_projects, run: showProjects},
        {name: '/experience', description: S.cmd_experience, run: showExperience},
        {name: '/contact', description: S.cmd_contact, run: showContact},
        {name: '/clear', description: S.cmd_clear, run: clear}
    ];

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function link(text, url) {
        var a = el('a', null, text);
        a.href = url;
        if (!/^mailto:/i.test(url)) {
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
        }
        return a;
    }

    function append(node) {
        log.appendChild(node);
        scrollToEnd();
        return node;
    }

    function scrollToEnd() {
        log.scrollTop = log.scrollHeight;
    }

    function open() {
        root.classList.add('is-open');
    }

    /* ---- Minimal Markdown: **bold**, `code`, [text](url), bare URLs, "- " lists ---- */

    var INLINE = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(https?:\/\/[^\s<>"')\]]+)/g;

    function renderInline(parent, text) {
        var last = 0;
        var match;
        INLINE.lastIndex = 0;
        while ((match = INLINE.exec(text))) {
            if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)));
            if (match[1] != null) parent.appendChild(el('strong', null, match[1]));
            else if (match[2] != null) parent.appendChild(el('code', null, match[2]));
            else if (match[3] != null) parent.appendChild(link(match[3], match[4]));
            else {
                // Sentence punctuation right after a bare URL is not part of it.
                var url = match[5].replace(/[.,;:!?。、，]+$/, '');
                parent.appendChild(link(url, url));
                INLINE.lastIndex = match.index + url.length;
            }
            last = INLINE.lastIndex;
        }
        if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
    }

    function renderMarkdown(parent, text) {
        parent.textContent = '';
        text.split('\n').forEach(function (line, i) {
            if (i > 0) parent.appendChild(document.createTextNode('\n'));
            renderInline(parent, line.replace(/^(\s*)[-*]\s+/, '$1• ').replace(/^#+\s+/, ''));
        });
    }

    /* ---- Local slash commands ---- */

    function output() {
        var row = el('div', 'agent-output');
        var body = el('div');
        row.appendChild(body);
        append(row);
        return body;
    }

    function table(body, rows) {
        var grid = el('div', 'agent-table');
        rows.forEach(function (row) {
            grid.appendChild(row[0]);
            grid.appendChild(row[1]);
        });
        body.appendChild(grid);
    }

    function showHelp() {
        var body = output();
        body.appendChild(el('div', null, S.help_title));
        table(body, COMMANDS.map(function (command) {
            return [el('span', 'agent-accent', command.name), el('span', null, command.description)];
        }));
        body.appendChild(el('div', 'agent-dim', S.help_footer));
    }

    function showProjects() {
        var body = output();
        data.projects.forEach(function (project) {
            var item = el('div');
            item.appendChild(project.url ? link(project.name, project.url) : el('strong', null, project.name));
            if (project.description) item.appendChild(document.createTextNode('  ' + project.description));
            body.appendChild(item);
        });
    }

    function showExperience() {
        var body = output();
        [[data.labels.education, data.education], [data.labels.experience, data.experience]].forEach(function (group) {
            if (!group[1].length) return;
            body.appendChild(el('div', 'agent-accent', group[0]));
            group[1].forEach(function (item) {
                var row = el('div');
                row.appendChild(el('strong', null, item.name));
                row.appendChild(document.createTextNode('  ' + item.detail));
                if (item.date) row.appendChild(el('span', 'agent-dim', '  ' + item.date));
                body.appendChild(row);
            });
        });
    }

    function showContact() {
        table(output(), data.contact.map(function (item) {
            return [el('span', 'agent-dim', item.label), link(item.text, item.url)];
        }));
    }

    function clear() {
        if (controller) controller.abort();
        messages = [];
        log.textContent = '';
        log.appendChild(welcome.cloneNode(true));
    }

    /* ---- Slash-command menu ---- */

    function menuMatches() {
        var value = input.value;
        if (value[0] !== '/' || /\s/.test(value)) return [];
        return COMMANDS.filter(function (command) { return command.name.indexOf(value) === 0; });
    }

    function updateMenu() {
        var matches = menuMatches();
        menu.textContent = '';
        menu.hidden = matches.length === 0;
        if (menuIndex >= matches.length) menuIndex = 0;
        matches.forEach(function (command, i) {
            var item = el('li');
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', String(i === menuIndex));
            item.appendChild(el('span', null, command.name));
            item.appendChild(el('span', null, command.description));
            // mousedown, not click: a click would first blur the input.
            item.addEventListener('mousedown', function (event) {
                event.preventDefault();
                input.value = command.name;
                submit();
            });
            menu.appendChild(item);
        });
    }

    /* ---- Asking the backend ---- */

    function status() {
        var frames = ['✻', '✽', '✶', '✳', '✢', '·'];
        var row = el('div', 'agent-status');
        var mark = el('span', null, frames[0]);
        row.appendChild(mark);
        row.appendChild(document.createTextNode(' ' + S.thinking + '…'));
        row.appendChild(el('span', 'agent-dim', '(' + S.interrupt_hint + ')'));
        append(row);
        var frame = 0;
        var timer = reducedMotion ? null : setInterval(function () {
            frame = (frame + 1) % frames.length;
            mark.textContent = frames[frame];
        }, 140);
        return function remove() {
            clearInterval(timer);
            row.remove();
        };
    }

    function fail(row, body, message) {
        row.classList.add('is-error');
        body.textContent = message;
        scrollToEnd();
    }

    function errorMessage(code) {
        return S[code] || S.error;
    }

    // Reads the backend's event stream, calling onText for each piece of the answer.
    // Resolves with an error code, or null when the stream ended normally.
    function readStream(response, onText) {
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        var error = null;

        function handle(line) {
            if (line.indexOf('data:') !== 0) return;
            var payload = line.slice(5).trim();
            if (payload === '[DONE]') return;
            var event;
            try { event = JSON.parse(payload); } catch (e) { return; }
            if (event.error) error = event.error;
            else if (event.text) onText(event.text);
        }

        function pump() {
            return reader.read().then(function (result) {
                buffer += decoder.decode(result.value || new Uint8Array(), {stream: !result.done});
                var lines = buffer.split('\n');
                buffer = lines.pop();
                lines.forEach(handle);
                if (!result.done) return pump();
                handle(buffer);
                return error;
            });
        }
        return pump();
    }

    function ask(question) {
        var tool = el('div', 'agent-tool');
        var toolBody = el('span', null, 'Read(');
        toolBody.appendChild(link('llms.txt', '/llms.txt'));
        toolBody.appendChild(document.createTextNode(')'));
        tool.appendChild(toolBody);
        append(tool);

        var removeStatus = status();
        var row = el('div', 'agent-answer');
        var body = el('div');
        row.appendChild(body);
        var answer = '';
        var request = new AbortController();
        controller = request;
        var history = messages.slice(-MAX_HISTORY).concat([{role: 'user', text: question}]);

        function show() {
            if (!row.parentNode) {
                removeStatus();
                append(row);
            }
        }

        fetch(endpoint, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({lang: lang, messages: history}),
            signal: request.signal
        }).then(function (response) {
            if (!response.ok) {
                return response.json().catch(function () { return {}; }).then(function (json) {
                    return json.error || 'error';
                });
            }
            return readStream(response, function (text) {
                answer += text;
                show();
                renderMarkdown(body, answer);
                scrollToEnd();
            });
        }).then(function (error) {
            show();
            if (error && !answer) fail(row, body, errorMessage(error));
            else if (answer) {
                messages.push({role: 'user', text: question}, {role: 'assistant', text: answer.slice(0, 4000)});
            } else fail(row, body, errorMessage('empty'));
        }).catch(function (error) {
            if (error && error.name === 'AbortError') {
                // Nothing to add if /clear wiped the screen in the meantime. Otherwise a
                // partial answer stays visible but out of the history, which must alternate.
                if (log.contains(tool)) append(el('div', 'agent-dim', '⎿ ' + S.interrupted));
                return;
            }
            show();
            fail(row, body, errorMessage('error'));
        }).then(function () {
            removeStatus();
            if (controller === request) controller = null;
        });
    }

    /* ---- Input handling ---- */

    function submit() {
        var value = input.value.trim();
        if (!value || controller) return;
        input.value = '';
        menuIndex = 0;
        updateMenu();
        open();
        inputHistory.push(value);
        historyIndex = -1;

        if (value[0] === '/') {
            var command = COMMANDS.filter(function (c) { return c.name === value.toLowerCase(); })[0];
            if (command && command.run === clear) return clear();
            append(el('div', 'agent-user', value));
            if (command) command.run();
            else append(el('div', 'agent-dim', S.unknown_command.replace('[cmd]', value)));
            scrollToEnd();
            return;
        }
        append(el('div', 'agent-user', value));
        if (Array.from(value).length > maxInput) {
            append(el('div', 'agent-dim', S.too_long.replace('[max]', maxInput)));
            return;
        }
        ask(value);
    }

    function recall(step) {
        if (!inputHistory.length) return;
        if (historyIndex === -1) {
            if (step > 0) return;
            draft = input.value;
            historyIndex = inputHistory.length;
        }
        historyIndex += step;
        if (historyIndex >= inputHistory.length) {
            historyIndex = -1;
            input.value = draft;
        } else {
            historyIndex = Math.max(0, historyIndex);
            input.value = inputHistory[historyIndex];
        }
        updateMenu();
    }

    form.addEventListener('submit', function (event) {
        event.preventDefault();
        submit();
    });

    input.addEventListener('input', function () {
        menuIndex = 0;
        updateMenu();
    });

    input.addEventListener('keydown', function (event) {
        // Keys pressed while an IME is composing (Japanese, Chinese) belong to the IME.
        if (event.isComposing || event.keyCode === 229) return;
        var matches = menuMatches();
        if (event.key === 'Escape') {
            if (controller) controller.abort();
            else if (matches.length) { input.value = ''; updateMenu(); }
            return;
        }
        if (matches.length) {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                menuIndex = (menuIndex + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
                updateMenu();
            } else if (event.key === 'Tab' || event.key === 'Enter') {
                event.preventDefault();
                input.value = matches[menuIndex].name;
                if (event.key === 'Enter') submit();
                else updateMenu();
            }
            return;
        }
        if (event.key === 'ArrowUp') { event.preventDefault(); recall(-1); }
        else if (event.key === 'ArrowDown') { event.preventDefault(); recall(1); }
    });

    input.addEventListener('focus', open);
    input.addEventListener('blur', function () { menu.hidden = true; });
    input.addEventListener('focus', updateMenu);

    // Clicking anywhere in the terminal focuses the prompt, unless text is being selected.
    screen.addEventListener('click', function (event) {
        if (event.target.closest('a, li, input')) return;
        if (String(window.getSelection())) return;
        input.focus({preventScroll: true});
    });
})();
