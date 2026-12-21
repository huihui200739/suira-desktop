const encode = text => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
export function mailbox(value) {
  return typeof value === 'string' && value.length <= 254 &&
    /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value);
}

async function dial() {
  const {connect} = await import('cloudflare:sockets');
  return connect({hostname:'smtp.qq.com',port:465},{secureTransport:'on'});
}

// Only a positive response after DATA means accepted. Never automatically retry
// a connection dropped after the terminator, even if no response was received.
export async function submitMail({from,auth,to,id,text}, open=dial) {
  if (!mailbox(from) || !/@qq\.com$/i.test(from) || !mailbox(to) || !auth) return 'failed';
  let socket, timer, submitted=false, cancelled=false;
  async function exchange() {
    socket=await open();
    if (cancelled) { await socket.close(); return 'failed'; }
    const reader=socket.readable.getReader(), writer=socket.writable.getWriter();
    const decoder=new TextDecoder(), encoder=new TextEncoder();
    let pending='';
    async function expect(command, codes) {
      if (cancelled) throw Error();
      if (command) await writer.write(encoder.encode(command+'\r\n'));
      for (let lines=0;lines<64;lines++) {
        while (!pending.includes('\n')) {
          const {done,value}=await reader.read();
          if (done || cancelled) throw Error();
          pending+=decoder.decode(value,{stream:true});
          if (pending.length>16384) throw Error();
        }
        const n=pending.indexOf('\n');
        const line=pending.slice(0,n).trimEnd();
        pending=pending.slice(n+1);
        if (!/^\d{3}[- ]/.test(line+' ')) throw Error();
        if (line[3]==='-') continue;
        if (!codes.includes(Number(line.slice(0,3)))) {
          if (/^[45]/.test(line)) submitted=false;
          throw Error();
        }
        return;
      }
      throw Error();
    }
    await expect(null,[220]);
    await expect('EHLO suira.me',[250]);
    await expect('AUTH LOGIN',[334]);
    await expect(encode(from),[334]);
    await expect(encode(auth),[235]);
    await expect('MAIL FROM:<'+from+'>',[250]);
    await expect('RCPT TO:<'+to+'>',[250,251]);
    await expect('DATA',[354]);
    const message=[
      'From: Suira <'+from+'>','To: <'+to+'>',
      'Subject: =?UTF-8?B?'+encode('随序 · 反馈回复 #'+id.slice(0,8))+'?=',
      'Date: '+new Date().toUTCString(),'Message-ID: <'+crypto.randomUUID()+'@qq.com>',
      'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64','',encode(text).match(/.{1,76}/g).join('\r\n'),'.'
    ];
    submitted=true;
    await expect(message.join('\r\n'),[250]);
    return 'accepted';
  }
  try {
    return await Promise.race([exchange(),new Promise((_,reject)=>{timer=setTimeout(reject,18000);})]);
  } catch {
    return submitted ? 'unknown' : 'failed';
  } finally {
    cancelled=true;
    clearTimeout(timer);
    socket?.close().catch(()=>{});
  }
}
