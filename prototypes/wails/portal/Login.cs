using System;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

class Login:Form {
 readonly WebView2 view=new WebView2();
 readonly JavaScriptSerializer json=new JavaScriptSerializer{MaxJsonLength=8*1024*1024};
 bool ready;
 static bool Allowed(string value){
  Uri u;
  return Uri.TryCreate(value,UriKind.Absolute,out u)&&u.Scheme=="https"&&u.IsDefaultPort&&
   u.UserInfo==""&&(u.Host=="sso.vmrack.net"||u.Host=="console.vmrack.net");
 }
 async void Open(object sender,EventArgs args){
  try{
   var env=await CoreWebView2Environment.CreateAsync(null,Environment.GetCommandLineArgs()[1]);
   var options=env.CreateCoreWebView2ControllerOptions();
   options.IsInPrivateModeEnabled=true;
   await view.EnsureCoreWebView2Async(env,options);
   var page=view.CoreWebView2;
   page.Settings.AreDevToolsEnabled=false;
   page.Settings.AreHostObjectsAllowed=false;
   page.Settings.IsWebMessageEnabled=false;
   page.Settings.AreDefaultContextMenusEnabled=false;
   page.Settings.AreBrowserAcceleratorKeysEnabled=false;
   page.NewWindowRequested+=(s,e)=>e.Handled=true;
   page.PermissionRequested+=(s,e)=>e.State=CoreWebView2PermissionState.Deny;
   page.DownloadStarting+=(s,e)=>e.Cancel=true;
   page.NavigationStarting+=(s,e)=>e.Cancel=!Allowed(e.Uri);
   page.ProcessFailed+=(s,e)=>Environment.Exit(1);
   page.NavigationCompleted+=(s,e)=>{
    if(!e.IsSuccess||ready||!Allowed(page.Source)||new Uri(page.Source).Host!="console.vmrack.net")return;
    ready=true;Hide();Console.WriteLine("{\"ready\":true}");
   };
   page.Navigate("https://sso.vmrack.net/sign-in?redirect=https%3A%2F%2Fconsole.vmrack.net%2F");
   for(;;){
    var line=await Task.Run(()=>Console.ReadLine());
    if(line==null){Close();return;}
    if(!ready||!Allowed(page.Source)||new Uri(page.Source).Host!="console.vmrack.net"||line.Length>1048576)Environment.Exit(1);
    string expression="(async()=>{const q="+json.Serialize(json.DeserializeObject(line))+";if(location.origin!=='https://console.vmrack.net'||!q.path.startsWith('/v1/'))throw Error();const r=await fetch('https://api.vmrack.net'+q.path,{credentials:'include',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json','Accept-Language':'zh-CN'},method:q.method,body:q.body||undefined});return {status:r.status,body:await r.text()}})()";
    var reply=await page.CallDevToolsProtocolMethodAsync("Runtime.evaluate",json.Serialize(new{expression,awaitPromise=true,returnByValue=true}));
    var outer=json.Deserialize<System.Collections.Generic.Dictionary<string,object>>(reply);
    var result=(System.Collections.Generic.Dictionary<string,object>)outer["result"];
    Console.WriteLine(json.Serialize(result["value"]));
   }
  }catch{Environment.Exit(1);}
 }
 [STAThread]static void Main(){
  Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
  Application.EnableVisualStyles();
  var app=new Login{Text="VMRack 登录 · sso.vmrack.net",Width=1000,Height=740,StartPosition=FormStartPosition.CenterScreen};
  app.view.Dock=DockStyle.Fill;app.Controls.Add(app.view);app.Shown+=app.Open;
  app.FormClosing+=(s,e)=>{if(!app.ready)Console.WriteLine("{\"cancel\":true}");};
  Application.Run(app);
 }
}
