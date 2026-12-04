const samplePhoto = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGM0bfZkgAEmOAudAwAlrQEHYToNGAAAAABJRU5ErkJggg==','base64');

export async function receivePhoto(server,cookie,itemId,location='',photo=samplePhoto) {
  const response = await fetch(server.origin+'/api/warehouse/pending/'+itemId+'/receive?'+new URLSearchParams({location}),{
    method:'POST',headers:{Origin:server.origin,'Content-Type':'image/png',...(cookie ? {Cookie:cookie} : {})},body:photo
  });
  return {status:response.status,value:await response.json()};
}
