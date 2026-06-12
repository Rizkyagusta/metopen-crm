const http = require('http');
const https = require('https');
const { exec } = require('child_process');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = process.env.REDIRECT_URI || 'http://localhost:8080';
const FORM_ID = process.env.GOOGLE_FORM_ID;
const SCOPE = 'https://www.googleapis.com/auth/forms.body';

function httpsRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch(e) { resolve({ status: res.statusCode, data }); }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function exchangeCode(code) {
  const body = new URLSearchParams({
    code,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: REDIRECT_URI,
    grant_type: 'authorization_code'
  }).toString();
  const res = await httpsRequest({
    hostname: 'oauth2.googleapis.com',
    path: '/token',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
  }, body);
  return res.data;
}

async function getForm(token) {
  return httpsRequest({
    hostname: 'forms.googleapis.com',
    path: `/v1/forms/${FORM_ID}`,
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` }
  });
}

async function batchUpdate(token, requests) {
  const body = JSON.stringify({ requests });
  return httpsRequest({
    hostname: 'forms.googleapis.com',
    path: `/v1/forms/${FORM_ID}:batchUpdate`,
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
  }, body);
}

function detectLikert(question) {
  if (question.scaleQuestion) return 'scaleQuestion';
  if (question.choiceQuestion) {
    const vals = (question.choiceQuestion.options || []).map(o => (o.value || '').toLowerCase());
    const likertKeywords = ['strongly','agree','disagree','netral','setuju','sangat','never','always','often','rarely','satisfied','poor','excellent','very'];
    if (vals.some(v => likertKeywords.some(kw => v.includes(kw)))) return 'choiceQuestion-likert';
  }
  if (question.rowQuestion) return 'rowQuestion';
  return null;
}

async function modifyForm(token) {
  console.log('\nFetching form...');
  const formRes = await getForm(token);

  if (formRes.status !== 200) {
    console.error('Failed to fetch form:', JSON.stringify(formRes.data, null, 2));
    return;
  }

  const form = formRes.data;
  console.log(`Form: "${form.info?.title}"`);
  console.log(`Items: ${form.items?.length || 0}\n`);

  const requests = [];
  const toConvert = [];

  for (let i = 0; i < (form.items || []).length; i++) {
    const item = form.items[i];
    const q = item.questionItem?.question;
    if (!q) continue;

    const qType = Object.keys(q).find(k => k.endsWith('Question')) || 'unknown';
    console.log(`[${i}] "${item.title}" → ${qType}`);

    const likertType = detectLikert(q);
    if (likertType) {
      toConvert.push({ item, index: i, likertType });
    }
  }

  if (toConvert.length === 0) {
    console.log('\nNo Likert-scale questions detected automatically.');
    console.log('Printing all question details for manual inspection...\n');
    for (let i = 0; i < (form.items || []).length; i++) {
      const item = form.items[i];
      const q = item.questionItem?.question;
      if (!q) continue;
      console.log(`[${i}] "${item.title}"`);
      console.log(JSON.stringify(q, null, 2));
      console.log('---');
    }
    return;
  }

  console.log(`\nFound ${toConvert.length} Likert question(s) to convert to Linear Scale:`);

  for (const { item, index, likertType } of toConvert) {
    const q = item.questionItem.question;
    console.log(`  → [${index}] "${item.title}" (${likertType})`);

    requests.push({
      updateItem: {
        item: {
          itemId: item.itemId,
          title: item.title,
          description: item.description,
          questionItem: {
            question: {
              questionId: q.questionId,
              required: q.required || false,
              scaleQuestion: {
                low: 1,
                high: 5,
                lowLabel: 'Sangat Tidak Setuju',
                highLabel: 'Sangat Setuju'
              }
            }
          }
        },
        location: { index },
        updateMask: 'title,description,questionItem'
      }
    });
  }

  console.log('\nApplying updates...');
  const updateRes = await batchUpdate(token, requests);

  if (updateRes.status === 200) {
    console.log(`\nDone! ${requests.length} question(s) converted to Linear Scale (1–5).`);
  } else {
    console.error('\nUpdate failed:', JSON.stringify(updateRes.data, null, 2));
  }
}

// Start local server & open browser
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost:8080');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');

  if (error) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<h2 style="color:red">Error: ${error}</h2><p>Check console for details.</p>`);
    console.error('\nAuth error:', error);
    server.close();
    return;
  }

  if (code) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h2 style="color:green">Authorization successful!</h2><p>You can close this tab. Check the terminal.</p>');
    server.close();

    console.log('\nAuth code received. Exchanging for token...');
    const tokenData = await exchangeCode(code);

    if (tokenData.error) {
      console.error('Token exchange failed:', tokenData);
      return;
    }

    console.log('Access token obtained.');
    await modifyForm(tokenData.access_token);
  }
});

server.listen(8080, () => {
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(CLIENT_ID)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&scope=${encodeURIComponent(SCOPE)}&access_type=offline&prompt=consent`;

  console.log('=== Google Form OAuth Tool ===');
  console.log('Opening browser for authorization...');
  console.log('Please click "Allow" when prompted.\n');

  exec(`start "" "${authUrl}"`, (err) => {
    if (err) {
      console.log('Could not auto-open browser. Please visit this URL manually:');
      console.log(authUrl);
    }
  });

  console.log('Waiting for authorization on http://localhost:8080 ...\n');
});
