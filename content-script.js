async function waitForElement(getElement, identifier, requireFreshResult = false, timeoutMs = 15000) {
    const initialElement = document[getElement](identifier);
    const initialClassName = initialElement ? initialElement.getAttribute('class') : null;

    if (initialElement && !requireFreshResult) {
        return initialElement;
    }

    // A leftover result element from the previous submission can already match
    // this selector, so we can't just accept whatever's currently there - we
    // have to wait for it to actually change (new node, or class mutated).
    const isFreshResult = (element) =>
        element && (element !== initialElement || element.getAttribute('class') !== initialClassName);

    return new Promise((resolve) => {
        let timer;
        const finish = (element) => {
            observer.disconnect();
            clearTimeout(timer);
            resolve(element);
        };
        const observer = new MutationObserver(() => {
            const element = document[getElement](identifier);
            if (requireFreshResult ? isFreshResult(element) : element) {
                finish(element);
            }
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            ...(requireFreshResult && { attributes: true, attributeFilter: ['class'] })
        });

        // Every wait is bounded. An element that never shows up would otherwise
        // hang the submission handler with no toast and nothing in the console.
        timer = setTimeout(() => finish(document[getElement](identifier)), timeoutMs);
    });
}

function getDate() {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}


function showToast(message, color, duration = 3000) {
    if (!document.getElementById('toast-style')) {
      const style = document.createElement('style');
      style.id = 'toast-style';
      style.textContent = `
      .toast {
        position: fixed;
        top: 24px;
        right: 24px;
        background-color: ${color};
        color: white;
        padding: 12px 20px;
        border-radius: 5px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        font-family: sans-serif;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.3s ease, transform 0.3s ease;
        transform: translateY(-20px);
        z-index: 9999;
      }
    
      .toast.show {
        opacity: 1;
        pointer-events: auto;
        transform: translateY(0);
      }
    `;
      document.head.appendChild(style);
    }
  
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    toast.style.backgroundColor = color;
    document.body.appendChild(toast);
  
    void toast.offsetHeight;
    toast.classList.add('show');
  
    setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 300);
    }, duration);
}


async function findExistingFile(dataToFind, pathName) {
    const response = await fetch(
        `https://api.github.com/repos/${config.github.username}/${config.github.repo_name}/contents/${pathName}`, dataToFind
    );
    const data = await response.json();
    return {
        "response": data,
        "status": response.status
    };
}

async function uploadToGitHub(pathName, dataToAdd) {
    const response = await fetch(
        `https://api.github.com/repos/${config.github.username}/${config.github.repo_name}/contents/${pathName}`,
        {
            method: 'PUT',
            headers: {
                'Authorization': `Bearer ${config.github.token}`,
                'X-GitHub-Api-Version': '2022-11-28'
            },
            body: JSON.stringify(dataToAdd)
        }
    );
    const data = await response.json();
    const status = response.status;
    return {
        "response": data,
        "status": status
    };
}


function getLanguage(language) {
    const leetcodeLanguages = {
        python: 'py', python3: 'py', java: 'java', cpp: 'cpp', c: 'c',
        csharp: 'cs', javascript: 'js', typescript: 'ts', golang: 'go',
        rust: 'rs', ruby: 'rb', swift: 'swift', kotlin: 'kt', scala: 'scala',
        php: 'php', dart: 'dart', racket: 'rkt', erlang: 'erl', elixir: 'ex',
        mysql: 'sql', mssql: 'sql', oraclesql: 'sql', postgresql: 'sql', bash: 'sh'
    };
    if (Object.hasOwn(leetcodeLanguages, language)) return leetcodeLanguages[language];
    if (language === "Python") {
        return "py";
    } else if (language === "Java") {
        return "java";
    } else if (language === "C++") {
        return "cpp";
    } else if (language === "C#") {
        return "c";
    } else if (language === "JavaScript") {
        return "js";
    }
    return "py";
}

function isUploadOk(result) {
    return result.status === 200 || result.status === 201;
}

// Returns both results so the caller can tell a total failure from a solution
// that landed while the problem description did not.
async function addContentToGitHub(code, questionTitle, questionContent, language, site) {
    const title = questionTitle.replaceAll(' ', '-').toLowerCase().trim();
    // Both PUTs commit against the branch head, so running them in parallel
    // makes the loser fail on a stale head.
    const solution = await addToGithub(code, title, "solution", getLanguage(language), site);
    const problem = await addToGithub(questionContent, title, "problem", "md", site);
    return { solution, problem };
}

const RETRYABLE_STATUSES = [404, 409, 422, 500, 502, 503, 504];

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function attemptAddToGithub(content, pathName, message) {
    const dataToAdd = {
        owner: config.github.username,
        repo: config.github.repo_name,
        path: 'PATH',
        message: message,
        committer: {
            name: config.github.committer_name,
            email: config.github.committer_email
        },
        content: btoa(String.fromCharCode(...new TextEncoder().encode(content)))
    }

    // Try creating first; GitHub returns 422 only if the file already
    // exists and needs a sha, which is the only case worth a lookup.
    const created = await uploadToGitHub(pathName, dataToAdd);
    if (created.status !== 422) {
        return {
            "response": created,
            "status": created.status
        };
    }

    const dataToFind = {
        owner: config.github.username,
        repo: config.github.repo_name,
        path: 'PATH',
        headers: {
            'Authorization': `Bearer ${config.github.token}`,
            'X-GitHub-Api-Version': '2022-11-28'
        }
    }
    const existingFile = await findExistingFile(dataToFind, pathName);
    if (existingFile.status !== 200) {
        return {
            "response": existingFile,
            "status": existingFile.status
        };
    }

    // GitHub turns an identical re-PUT into an empty commit.
    const existingContent = (existingFile.response.content || '').replace(/\s/g, '');
    if (existingContent === dataToAdd.content) {
        return {
            "response": existingFile,
            "status": 200,
            "updated": true
        };
    }

    dataToAdd.sha = existingFile.response.sha;
    const updated = await uploadToGitHub(pathName, dataToAdd);
    return {
        "response": updated,
        "status": updated.status,
        "updated": true
    };
}

// Retries replay the whole sequence. On failure the sha and the branch head
// are both stale, so resending the same PUT would just fail again.
async function addToGithub(content, title, contentType, fileType, site) {
    const date = getDate();
    const pathName = `${site}/${title}/${date}/${contentType}.${fileType}`;
    const message = `Added ${title} on ${date}`;
    let last = { "response": null, "status": 500 };

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            last = await attemptAddToGithub(content, pathName, message);
        } catch (error) {
            console.error(error);
            last = { "response": error, "status": 500 };
        }

        if (last.status === 200 || last.status === 201) {
            return last;
        }
        if (!RETRYABLE_STATUSES.includes(last.status)) {
            return last;
        }
        if (attempt < 2) {
            await delay(500 * (attempt + 1));
        }
    }

    return last;
}

function formatArticleComponent(title, articleComponent) {
    if (!articleComponent) return '';
    
    let markdown = `# **${title}**\n\n`;
    
    function processNode(node) {
        if (node.nodeType === Node.TEXT_NODE) {
            return node.textContent.trim();
        }
        
        if (node.nodeType === Node.ELEMENT_NODE) {
            const tagName = node.tagName.toLowerCase();
            const textContent = node.textContent.trim();
            
            switch (tagName) {
                case 'p':
                    if (textContent) {
                        return textContent + '\n\n';
                    }
                    break;
                    
                case 'div':
                    if (node.classList.contains('code-toolbar')) {
                        const codeElement = node.querySelector('code');
                        if (codeElement) {
                            return '```\n' + codeElement.textContent + '\n```\n\n';
                        }
                    }
                    let divContent = '';
                    for (const child of node.childNodes) {
                        divContent += processNode(child);
                    }
                    return divContent;
                    
                case 'ul':
                    let ulContent = '';
                    const listItems = node.querySelectorAll('li');
                    for (const li of listItems) {
                        ulContent += '- ' + li.textContent.trim() + '\n';
                    }
                    return ulContent + '\n';
                    
                case 'ol':
                    let olContent = '';
                    const orderedItems = node.querySelectorAll('li');
                    for (let i = 0; i < orderedItems.length; i++) {
                        olContent += (i + 1) + '. ' + orderedItems[i].textContent.trim() + '\n';
                    }
                    return olContent + '\n';
                    
                case 'details':
                    if (node.classList.contains('hint-accordion')) {
                        const summary = node.querySelector('summary');
                        const content = node.querySelector('div') || node.querySelector('p');
                        if (summary && content) {
                            return '### ' + summary.textContent.trim() + '\n\n' + 
                                   content.textContent.trim() + '\n\n';
                        }
                    }
                    break;
                    
                case 'br':
                    return '\n';
                    
                case 'strong':
                case 'b':
                    return '**' + textContent + '**';
                    
                case 'em':
                case 'i':
                    return '*' + textContent + '*';
                    
                case 'code':
                    if (node.parentElement && node.parentElement.classList.contains('code-toolbar')) {
                        return '```\n' + textContent + '\n```\n\n';
                    }
                    return '`' + textContent + '`';
                    
                case 'pre':
                    return '```\n' + textContent + '\n```\n\n';
                    
                case 'h1':
                case 'h2':
                case 'h3':
                case 'h4':
                case 'h5':
                case 'h6':
                    const level = parseInt(tagName.charAt(1));
                    const prefix = '#'.repeat(level);
                    return prefix + ' ' + textContent + '\n\n';
                    
                default:
                    let content = '';
                    for (const child of node.childNodes) {
                        content += processNode(child);
                    }
                    return content;
            }
        }
        
        return '';
    }
    
    for (const child of articleComponent.childNodes) {
        markdown += processNode(child);
    }
    
    return markdown.trim();
}

function isSubmissionAccepted(resultElement) {
    return !!resultElement && resultElement.classList.contains('submission-result-accepted');
}

function getLeetCodeProblemSlug() {
    return location.pathname.match(/^\/problems\/([a-z0-9-]+)(?:\/|$)/)?.[1];
}

// LeetCode can reuse the result node, updating only its text between submissions.
function waitForLeetCodeResult(slug, signal, timeoutMs = 15000) {
    const selector = '[data-e2e-locator="submission-result"]';
    const initial = document.querySelector(selector);
    const initialText = initial?.textContent.trim();
    const terminalResults = new Set([
        'Accepted', 'Wrong Answer', 'Time Limit Exceeded', 'Memory Limit Exceeded',
        'Output Limit Exceeded', 'Runtime Error', 'Compile Error', 'Internal Error', 'Unknown Error'
    ]);
    let changed = false;

    return new Promise(resolve => {
        let timer;
        const finish = result => {
            observer.disconnect();
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            resolve(result);
        };
        const abort = () => finish(null);
        const observer = new MutationObserver(() => {
            if (getLeetCodeProblemSlug() !== slug) return finish(null);
            const result = document.querySelector(selector);
            const text = result?.textContent.trim();
            changed ||= result !== initial || text !== initialText;
            if (changed && terminalResults.has(text)) finish(text);
        });
        observer.observe(document.documentElement, {
            childList: true, subtree: true, characterData: true,
            attributes: true, attributeFilter: ['data-e2e-locator']
        });
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => finish(null), timeoutMs);
        if (signal.aborted) finish(null);
    });
}

// Reads the problem from LeetCode's GraphQL API, since LeetCode removes the
// description from the page while another panel tab, like the result, is open.
async function fetchLeetCodeProblem(slug) {
    const response = await fetch('https://leetcode.com/graphql/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            query: 'query problem($titleSlug: String!) { question(titleSlug: $titleSlug) { title content } }',
            variables: { titleSlug: slug }
        })
    });
    if (!response.ok) throw new Error(`LeetCode GraphQL returned ${response.status}`);
    const { data } = await response.json();
    if (!data?.question?.content) throw new Error(`LeetCode GraphQL returned no description for ${slug}`);
    const body = new DOMParser().parseFromString(data.question.content, 'text/html').body;
    return formatArticleComponent(data.question.title, body);
}

let pendingLeetCodeSubmission;

async function handleLeetCodeSubmission(message) {
    if (location.hostname !== 'leetcode.com' || getLeetCodeProblemSlug() !== message.title ||
        typeof message.code !== 'string' || !message.code.trim() || typeof message.language !== 'string') return;

    pendingLeetCodeSubmission?.abort();
    const controller = new AbortController();
    pendingLeetCodeSubmission = controller;
    try {
        const result = await waitForLeetCodeResult(message.title, controller.signal);
        if (controller.signal.aborted || getLeetCodeProblemSlug() !== message.title) return;
        if (result !== 'Accepted') {
            showToast('Submission not accepted, skipping GitHub sync', '#e74c3c');
            return;
        }
        const markdown = await fetchLeetCodeProblem(message.title);
        const { solution, problem } = await addContentToGitHub(message.code, message.title, markdown, message.language, 'leetcode');
        if (!isUploadOk(solution)) {
            showToast('Failed to add to GitHub', '#e74c3c');
        } else if (!isUploadOk(problem)) {
            showToast('Solution saved, problem description failed', '#f39c12');
        } else {
            showToast(solution.updated ? 'Successfully updated in GitHub' : 'Successfully added to GitHub', '#007bff');
        }
    } catch (error) {
        console.error(error);
        showToast('Failed to add to GitHub', '#e74c3c');
    } finally {
        controller.abort();
        if (pendingLeetCodeSubmission === controller) pendingLeetCodeSubmission = null;
    }
}

chrome.runtime.onMessage.addListener(async (message, sender, sendResponse) => {
    if (message.type === 'LEETCODE_CODE_DATA') {
        await handleLeetCodeSubmission(message);
        return;
    }
    if (message.type === 'CODE_DATA' && message.code && message.title) {
        try {
            const resultElement = await waitForElement('querySelector', '.submission-result-accepted, .submission-result-wrong', true);
            if (!isSubmissionAccepted(resultElement)) {
                showToast('Submission not accepted, skipping GitHub sync', '#e74c3c');
                return;
            }

            const questionTitle = await waitForElement('querySelector', 'h1');
            const articleComponent = await waitForElement('querySelector', '.my-article-component-container');
            const languageElement = await waitForElement('querySelector', '.selected-language');
            if (!questionTitle || !articleComponent || !languageElement) {
                console.error('[Neetcode] missing page elements', {
                    questionTitle: !!questionTitle,
                    articleComponent: !!articleComponent,
                    languageElement: !!languageElement
                });
                showToast('Failed to add to GitHub', '#e74c3c');
                return;
            }
            const markdownContent = formatArticleComponent(questionTitle.textContent, articleComponent);

            const title = questionTitle.textContent.replaceAll(' ', '-').toLowerCase().trim();
            const { solution, problem } = await addContentToGitHub(message.code, title, markdownContent, languageElement.textContent, 'neetcode');
            if (!isUploadOk(solution)) {
                showToast('Failed to add to GitHub', '#e74c3c');
            } else if (!isUploadOk(problem)) {
                showToast('Solution saved, problem description failed', '#f39c12');
            } else {
                showToast(solution.updated ? 'Successfully updated in GitHub' : 'Successfully added to GitHub', '#007bff');
            }
        } catch (error) {
            showToast('Failed to add to GitHub', '#e74c3c');
        }
    }
});
