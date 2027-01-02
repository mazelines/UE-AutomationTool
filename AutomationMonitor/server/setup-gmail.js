import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { exchange, saveGrant, readGrant } from "./gmail-auth.js";

const {installed} = JSON.parse(await readFile(process.argv[2],"utf8"));
if(installed?.project_id !== "mazeline-drive-deploy") throw new Error("Expected Mazeline Drive Deploy desktop credentials");
const {client_id,client_secret} = installed;
const scope = "https://www.googleapis.com/auth/gmail.send";
const state = randomBytes(32).toString("hex");
const verifier = randomBytes(48).toString("base64url");
let redirect_uri;
let handled=false;
const server = createServer(async(req,res)=>{
  const url = new URL(req.url,redirect_uri);
  if(handled || url.pathname!=="/" || url.searchParams.get("state")!==state) return res.writeHead(400).end();
  handled=true;
  try {
    const tokens = await exchange({client_id,client_secret,redirect_uri,code:url.searchParams.get("code"),code_verifier:verifier,grant_type:"authorization_code"});
    if(!tokens.refresh_token || !tokens.scope?.split(" ").includes(scope)) throw new Error("Gmail send permission missing");
    await saveGrant({client_id,client_secret,refresh_token:tokens.refresh_token});
    await exchange({...await readGrant(),grant_type:"refresh_token"});
    res.end("Mazeline Gmail send authorization complete. You can close this tab.");
    console.log("Gmail send authorized and refresh tested");
  } catch(e) {
    res.writeHead(400).end("Authorization failed");
    console.error(e.message); process.exitCode=1;
  } finally {server.close();}
});
server.listen(0,"127.0.0.1",()=>{
  redirect_uri="http://127.0.0.1:"+server.address().port+"/";
  const params=new URLSearchParams({client_id,redirect_uri,scope,state,response_type:"code",access_type:"offline",prompt:"consent",code_challenge_method:"S256",code_challenge:createHash("sha256").update(verifier).digest("base64url")});
  const url="https://accounts.google.com/o/oauth2/v2/auth?"+params;
  const orca=process.env.ORCA_CLI_COMMAND;
  execFile(orca || "rundll32.exe",orca?["browser","tab","create","--url",url,"--json"]:["url.dll,FileProtocolHandler",url],{windowsHide:true},err=>{if(err) console.error("Browser launch failed");});
});
setTimeout(()=>server.close(),600000).unref();
