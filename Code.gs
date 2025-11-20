/**
 * Gmail Smart Reply Assistant (Apps Script + Gemini)
 *
 * - Appears in Gmail as an add-on when a message is opened
 * - Reads the current thread
 * - Summarizes the conversation and key points
 * - Generates a reply in a chosen tone
 * - Inserts the reply as a draft into the same thread
 */

const GEMINI_MODEL_ID = 'gemini-2.0-flash';
const MAX_THREAD_CHARS = 16000; // Limit context sent to Gemini

/**
 * Entry point for Gmail add-on when a message is opened.
 */
function onGmailMessageOpen(e) {
  return buildMainCard_(e, null);
}

/**
 * Main card builder.
 * If result is provided, shows AI output and "Insert draft" button.
 */
function buildMainCard_(e, result) {
  const messageId = e.gmail.messageId;
  const message = GmailApp.getMessageById(messageId);
  const thread = message.getThread();
  const threadId = thread.getId();
  const subject = thread.getFirstMessageSubject();

  const card = CardService.newCardBuilder();

  // Header
  card.setHeader(
    CardService.newCardHeader()
      .setTitle('Gmail Smart Reply Assistant')
      .setSubtitle(subject || 'No subject')
  );

  // Section: Instructions + tone selector + extra instructions
  const section = CardService.newCardSection()
    .setHeader('Generate AI Reply (Gemini)');

  section.addWidget(
    CardService.newKeyValue()
      .setContent('This assistant will read this email thread and draft a reply based on the conversation.')
  );

  // Tone dropdown
  const toneSelect = CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.DROPDOWN)
    .setFieldName('tone')
    .addItem('Professional', 'professional', true)
    .addItem('Friendly', 'friendly', false)
    .addItem('Concise', 'concise', false);

  section.addWidget(toneSelect);

  // Extra instructions
  section.addWidget(
    CardService.newTextInput()
      .setFieldName('extraInstructions')
      .setTitle('Extra instructions (optional)')
      .setHint('E.g. “Emphasize next steps”, “Be more apologetic”, “Mention the attached invoice”…')
  );

  // Generate button
  const generateAction = CardService.newAction()
    .setFunctionName('handleGenerateSmartReply')
    .setParameters({
      threadId: threadId,
      messageId: messageId
    });

  section.addWidget(
    CardService.newTextButton()
      .setText('Generate AI Reply')
      .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
      .setOnClickAction(generateAction)
  );

  card.addSection(section);

  // If we already have a Gemini result, show it
  if (result) {
    const resultSection = CardService.newCardSection()
      .setHeader('AI Suggestions');

    // Full structured output (summary + key points + suggested reply)
    resultSection.addWidget(
      CardService.newTextParagraph().setText(result.fullText)
    );

    // Button to insert reply as draft
    const insertAction = CardService.newAction()
      .setFunctionName('handleInsertDraftReply')
      .setParameters({
        messageId: messageId,
        replyText: result.replyText
      });

    resultSection.addWidget(
      CardService.newTextButton()
        .setText('Insert Reply as Draft')
        .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
        .setOnClickAction(insertAction)
    );

    card.addSection(resultSection);
  }

  return card.build();
}

/**
 * Handles the "Generate AI Reply" button click.
 * Calls Gemini with the thread context + tone + instructions.
 */
function handleGenerateSmartReply(e) {
  try {
    const threadId = e.parameters.threadId;
    const messageId = e.parameters.messageId;

    const formInputs = e.commonEventObject.formInputs || {};
    const toneInput =
      formInputs.tone && formInputs.tone.stringInputs
        ? formInputs.tone.stringInputs.value[0]
        : 'professional';

    const extraInput =
      formInputs.extraInstructions && formInputs.extraInstructions.stringInputs
        ? formInputs.extraInstructions.stringInputs.value[0]
        : '';

    const contextText = getThreadContext_(threadId);
    const result = generateReplyFromContext_(contextText, toneInput, extraInput);

    const card = buildMainCard_(e, result);
    const nav = CardService.newNavigation().updateCard(card);

    return CardService.newActionResponseBuilder()
      .setNavigation(nav)
      .setNotification(
        CardService.newNotification().setText('AI reply generated.')
      )
      .build();
  } catch (err) {
    return CardService.newActionResponseBuilder()
      .setNotification(
        CardService.newNotification().setText('Error: ' + err.message)
      )
      .build();
  }
}

/**
 * Handles "Insert Reply as Draft" button.
 * Creates a draft reply in the same thread using Gmail.
 */
function handleInsertDraftReply(e) {
  try {
    const messageId = e.parameters.messageId;
    const replyText = e.parameters.replyText;

    if (!replyText) {
      throw new Error('No reply text available.');
    }

    const message = GmailApp.getMessageById(messageId);
    message.createDraftReply(replyText);

    return CardService.newActionResponseBuilder()
      .setNotification(
        CardService.newNotification().setText('Draft reply created in this thread.')
      )
      .build();
  } catch (err) {
    return CardService.newActionResponseBuilder()
      .setNotification(
        CardService.newNotification().setText('Error: ' + err.message)
      )
      .build();
  }
}

/**
 * Build a plain-text representation of the thread for Gemini.
 */
function getThreadContext_(threadId) {
  const thread = GmailApp.getThreadById(threadId);
  const messages = thread.getMessages();
  let context = '';
  let total = 0;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const from = m.getFrom();
    const to = m.getTo();
    const date = m.getDate();
    let body = m.getPlainBody() || '';
    body = body.replace(/\r/g, '').trim();

    let chunk =
      'From: ' + from + '\n' +
      'To: ' + to + '\n' +
      'Date: ' + date + '\n\n' +
      body + '\n\n' +
      '---\n\n';

    if (total + chunk.length > MAX_THREAD_CHARS) {
      chunk = chunk.slice(0, Math.max(0, MAX_THREAD_CHARS - total));
      context += chunk;
      break;
    }

    context += chunk;
    total += chunk.length;

    if (total >= MAX_THREAD_CHARS) {
      break;
    }
  }

  return context;
}

/**
 * Calls Gemini with the thread context to generate:
 * - Summary
 * - Key points
 * - Suggested reply in the desired tone
 */
function generateReplyFromContext_(contextText, tone, extraInstructions) {
  if (!contextText || !contextText.trim()) {
    throw new Error('Unable to read thread context.');
  }

  const apiKey = getGeminiApiKey_();
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    GEMINI_MODEL_ID +
    ':generateContent';

  const toneLabel = tone || 'professional';
  const extra = extraInstructions ? extraInstructions.trim() : '';

  const systemInstruction = [
    'You are an assistant that drafts email replies based on the conversation below.',
    'You MUST follow these steps:',
    '1) Provide a very short summary (2–3 sentences).',
    '2) List key points as bullet points.',
    '3) Draft a full email reply in the requested tone.',
    '',
    'Format your response EXACTLY like this:',
    '',
    'Summary:',
    '<summary here>',
    '',
    'Key points:',
    '- point 1',
    '- point 2',
    '',
    'Suggested reply:',
    '<email reply here>',
    ''
  ].join('\n');

  const prompt =
    systemInstruction +
    '\n\nRequested tone: ' + toneLabel +
    (extra ? '\nExtra instructions: ' + extra : '') +
    '\n\n=== EMAIL THREAD START ===\n' +
    contextText +
    '\n=== EMAIL THREAD END ===';

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }]
      }
    ],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 512
    }
  };

  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    muteHttpExceptions: true,
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: JSON.stringify(payload)
  });

  const code = response.getResponseCode();
  const raw = response.getContentText();

  if (code !== 200) {
    throw new Error('Gemini API error (HTTP ' + code + '): ' + raw);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error('Failed to parse Gemini response: ' + err + ' | Raw: ' + raw);
  }

  if (!data.candidates || !data.candidates.length) {
    throw new Error('No candidates returned from Gemini. Raw: ' + raw);
  }

  const parts =
    data.candidates[0].content && data.candidates[0].content.parts
      ? data.candidates[0].content.parts
      : [];

  const fullText = parts
    .map(function (p) {
      return p.text || '';
    })
    .join('')
    .trim();

  const replyText = extractReplySection_(fullText);

  return {
    fullText: fullText,
    replyText: replyText
  };
}

/**
 * Extract the reply portion from the Gemini output after "Suggested reply:".
 */
function extractReplySection_(fullText) {
  if (!fullText) return '';

  const marker = 'Suggested reply:';
  const lower = fullText.toLowerCase();
  const idx = lower.indexOf(marker.toLowerCase());

  if (idx === -1) {
    // Fallback: use full text if marker not found
    return fullText.trim();
  }

  return fullText.slice(idx + marker.length).trim();
}

/**
 * Get Gemini API key from Script Properties.
 */
function getGeminiApiKey_() {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY is not set.');
  return key;
}
