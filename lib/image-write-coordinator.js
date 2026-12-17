'use strict';

// A directory switch waits for old writers. New writes wait for the switch.
function createImageWriteCoordinator() {
  let imageStorageMigrationActive = false;
  let imageStorageMigrationBarrier = Promise.resolve();
  let activeImageStorageWrites = 0;
  let imageStorageWritesDrained = null;
  async function withImageStorageWrite(operation) {
    while (imageStorageMigrationActive) await imageStorageMigrationBarrier;
    activeImageStorageWrites++;
    try { return await operation(); }
    finally {
      activeImageStorageWrites--;
      if (!activeImageStorageWrites && imageStorageWritesDrained) {
        const resolve = imageStorageWritesDrained;
        imageStorageWritesDrained = null;
        resolve();
      }
    }
  }
  async function pauseImageStorageWrites() {
    imageStorageMigrationActive = true;
    let release;
    imageStorageMigrationBarrier = new Promise(resolve => { release = resolve; });
    if (activeImageStorageWrites) await new Promise(resolve => { imageStorageWritesDrained = resolve; });
    return () => {
      imageStorageMigrationActive = false;
      release();
      imageStorageMigrationBarrier = Promise.resolve();
    };
  }
  let imageDirQueue = Promise.resolve();
  function queueImageDirChange(work) {
    const next = imageDirQueue.catch(() => {}).then(work);
    imageDirQueue = next.catch(() => {});
    return next;
  }
  function migrate(work) {
    return queueImageDirChange(async()=>{
      const resume=await pauseImageStorageWrites();
      try {return await work();}
      finally {resume();}
    });
  }
  return {write:withImageStorageWrite,migrate};
}
module.exports={createImageWriteCoordinator};
