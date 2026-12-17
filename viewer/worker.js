import { STLLoader } from 'three/addons/loaders/STLLoader.js';
(function(){
  let occtPromise;
  const wasmBlockedMessage='当前浏览器已禁用 WebAssembly（常见于 Microsoft Edge「增强安全模式」）。请点击地址栏左侧图标关闭本站的增强安全模式后重试。';
  self.onmessage=async event=>{
    try {
      const {format,bytes}=event.data;let result;
      if(format==='stl'){
        const geometry=new STLLoader().parse(bytes);
        if(!geometry.attributes.position?.count)throw new Error('STL 文件中没有可显示的几何体。');
        result={root:{name:'STL',meshes:[0],children:[]},meshes:[{name:'STL 模型',attributes:{position:{array:geometry.attributes.position.array},normal:{array:geometry.attributes.normal.array}},index:null}]};
      }else{
        if(typeof WebAssembly!=='object')throw new Error(wasmBlockedMessage);
        if(!occtPromise){importScripts('/cad-vendor/occt-import-js.js');occtPromise=occtimportjs({locateFile:name=>'/cad-vendor/'+name,print:()=>{},printErr:()=>{}}).catch(err=>{occtPromise=null;throw err;});}
        const occt=await occtPromise;
        // 交互式标注尺寸精确到 0.01 mm（默认 0.002 mm）；缩略图预览支持传入更大的线性偏差降低内存与耗时。
        const linearDeflection=Number(event.data.linearDeflection)>0?Number(event.data.linearDeflection):0.002;
        result=occt.ReadStepFile(new Uint8Array(bytes),{linearUnit:'millimeter',linearDeflectionType:'absolute_value',linearDeflection,angularDeflection:0.5});
        if(!result.success||!result.meshes?.length)throw new Error('STEP 文件中没有可显示的几何体，请确认已包含引用的几何体。');
      }
      const buffers=[];
      for(const mesh of result.meshes){
        mesh.attributes.position.array=new Float32Array(mesh.attributes.position.array);buffers.push(mesh.attributes.position.array.buffer);
        if(mesh.attributes.normal){mesh.attributes.normal.array=new Float32Array(mesh.attributes.normal.array);buffers.push(mesh.attributes.normal.array.buffer);}
        if(mesh.index){mesh.index.array=new Uint32Array(mesh.index.array);buffers.push(mesh.index.array.buffer);}
      }
      self.postMessage({ok:true,root:result.root,meshes:result.meshes},buffers);
    }catch(error){
      const raw=String(error?.message||error||'');
      const friendly=/WebAssembly|wasm/i.test(raw)?wasmBlockedMessage:(raw||'无法解析此 CAD 模型。');
      self.postMessage({ok:false,error:friendly});
    }
  };
})();
