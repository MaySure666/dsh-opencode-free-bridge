// 预构建：把 src/*.js 同步到 lib/，保证 GitHub 直装时无需任何构建脚本授权。
// 纯文件拷贝 + 语法校验，不引入第三方打包器。

import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src')
const lib = join(root, 'lib')

await rm(lib, { recursive: true, force: true })
await mkdir(lib, { recursive: true })
const files = (await readdir(src)).filter((f) => f.endsWith('.js'))
for (const file of files) {
  execFileSync(process.execPath, ['--check', join(src, file)], { stdio: 'inherit' })
  await cp(join(src, file), join(lib, file))
}
console.log(`built ${files.length} modules into lib/`)
