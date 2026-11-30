const http=require('http'),fs=require('fs');
const dev=JSON.parse(fs.readFileSync('auth-data/dev-login.json','utf8'));
const body=Buffer.from(JSON.stringify({username:dev.username,password:dev.password}));
const req=http.request({host:'127.0.0.1',port:3000,path:'/api/auth/login',method:'POST',headers:{'Content-Type':'application/json','Content-Length':body.length}},s=>{
  let d='';s.on('data',c=>d+=c);s.on('end',async()=>{
    const ck=decodeURIComponent([].concat(s.headers['set-cookie']||[]).find(v=>v.startsWith('ml_session=')).split(';')[0].slice(11));
    for(const [from,to] of [['2026-09-02','2026-11-30']]){
      const t0=Date.now();
      const r=await fetch(`http://127.0.0.1:3000/api/ml/profit/orders?from=${from}&to=${to}`,{headers:{cookie:'ml_session='+ck}});
      const j=await r.json();
      console.log(from,to,'耗时',((Date.now()-t0)/1000).toFixed(1)+'s','单',j.apiTotal,'件',j.totals&&j.totals.units,'广告',j.ads&&j.ads.available);
    }
  });
});req.write(body);req.end();
