import * as fs from 'node:fs';
import * as path from 'node:path';
import { workerData } from 'node:worker_threads';
import AdmZip from 'adm-zip';

const { directory, temporary }: { directory: string; temporary: string } = workerData;
const zip = new AdmZip();
const pending = [directory];
while (pending.length) {
  const current = pending.pop()!;
  if (!fs.lstatSync(current).isDirectory() || path.relative(current, fs.realpathSync.native(current))) {
    throw new Error('实例目录包含链接，已停止导出');
  }
  for (const file of fs.readdirSync(current)) {
    if (['.git', 'node_modules', '.cache'].includes(file)
      || file.startsWith('.sillyclient-') || file.startsWith('.sc-import-tmp-')) continue;

    const full = path.join(current, file);
    const relative = path.relative(directory, full).split(path.sep).join('/');
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`实例包含链接，已停止导出：${relative}`);
    if (stat.isDirectory()) {
      zip.addFile(`${relative}/`, Buffer.alloc(0));
      pending.push(full);
    } else if (stat.isFile()) {
      const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.ino !== stat.ino || opened.birthtimeMs !== stat.birthtimeMs
          || path.relative(full, fs.realpathSync.native(full))) {
          throw new Error(`导出期间文件已变化：${relative}`);
        }
        zip.addFile(relative, fs.readFileSync(fd), '', opened);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
}

fs.writeFileSync(temporary, zip.toBuffer(), { flag: 'wx' });
