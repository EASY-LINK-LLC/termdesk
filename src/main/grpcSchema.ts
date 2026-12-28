import protobuf from 'protobufjs'
import descriptor from 'protobufjs/ext/descriptor/index.js'
import { create, createFileRegistry, fromBinary, type DescMethod, type FileRegistry } from '@bufbuild/protobuf'
import {
  FileDescriptorSetSchema,
  FileDescriptorProtoSchema,
  type DescriptorProto,
  type FileDescriptorProto,
} from '@bufbuild/protobuf/wkt'
import type { GrpcMethod } from '../shared/apiClient'

// Link imports in memory. Never pass a user-supplied import path to a filesystem or network loader.
function link(files: FileDescriptorProto[]) {
  // Older descriptor producers omit the optional JSON spelling.
  function fillNames(messages: DescriptorProto[]) {
    for (const message of messages) {
      for (const field of message.field)
        field.jsonName ||= field.name.replace(/_([a-zA-Z0-9]?)/g, (_, c: string) => c.toUpperCase())
      fillNames(message.nestedType)
    }
  }
  for (const file of files) fillNames(file.messageType)
  const byName = new Map(files.map((file) => [file.name, file]))
  const ordered = new Set<FileDescriptorProto>()
  const pending = new Set<string>()
  function add(file: FileDescriptorProto) {
    if (ordered.has(file)) return
    if (pending.has(file.name) || pending.size >= 64) throw Error('定义包含循环依赖或嵌套过深')
    pending.add(file.name)
    for (const name of file.dependency) {
      const dep = byName.get(name)
      if (!dep) throw Error('缺少依赖文件 ' + name)
      add(dep)
    }
    pending.delete(file.name)
    ordered.add(file)
  }
  files.forEach(add)
  return createFileRegistry(create(FileDescriptorSetSchema, { file: [...ordered] }))
}

export function reflectedSchema(buffers: Uint8Array[]) {
  try {
    return link(buffers.map((bytes) => fromBinary(FileDescriptorProtoSchema, bytes)))
  } catch {
    throw Error('服务反射返回的定义无效或缺少依赖，请导入 .proto 文件')
  }
}

export function localSchema(sources: string[]) {
  const root = new protobuf.Root()
  const common = new Set<string>()
  try {
    for (const source of sources) {
      const parsed = protobuf.parse(source, root, { keepCase: true })
      for (const path of parsed.imports ?? []) if (/^google\/protobuf\/\w+\.proto$/.test(path)) common.add(path)
    }
    for (const path of common) {
      const definition = protobuf.common.get(path)
      if (definition?.nested) root.addJSON(definition.nested)
    }
    root.resolveAll()
    // The descriptor extension emits relative names for fields, including synthetic map entries.
    const extended = root as protobuf.Root & { toDescriptor(syntax: string): protobuf.Message }
    const set = fromBinary(
      FileDescriptorSetSchema,
      descriptor.FileDescriptorSet.encode(extended.toDescriptor('proto3')).finish(),
    )
    const names = new Map<string, FileDescriptorProto>()
    function index(messages: DescriptorProto[], scope: string, file: FileDescriptorProto) {
      for (const message of messages) {
        const path = scope + '.' + message.name
        names.set(path, file)
        for (const e of message.enumType) names.set(path + '.' + e.name, file)
        index(message.nestedType, path, file)
      }
    }
    for (const file of set.file) {
      const scope = file.package ? '.' + file.package : ''
      index(file.messageType, scope, file)
      for (const e of file.enumType) names.set(scope + '.' + e.name, file)
    }
    for (const file of set.file) {
      function resolve(name: string, scope: string) {
        if (!name) return name
        let full = name
        if (!name.startsWith('.')) {
          while (scope && !names.has(scope + '.' + name)) scope = scope.slice(0, scope.lastIndexOf('.'))
          full = scope + '.' + name
        }
        const dep = names.get(full)
        if (dep && dep !== file && !file.dependency.includes(dep.name)) file.dependency.push(dep.name)
        return full
      }
      function qualify(messages: DescriptorProto[], scope: string) {
        for (const message of messages) {
          const path = scope + '.' + message.name
          for (const field of message.field) if (field.typeName) field.typeName = resolve(field.typeName, path)
          qualify(message.nestedType, path)
        }
      }
      const scope = file.package ? '.' + file.package : ''
      qualify(file.messageType, scope)
      for (const service of file.service)
        for (const method of service.method) {
          method.inputType = resolve(method.inputType, scope)
          method.outputType = resolve(method.outputType, scope)
        }
    }
    return link(set.file)
  } catch (error) {
    const line = error instanceof Error ? error.message.match(/line \d+/i)?.[0] : ''
    throw Error('无法解析 .proto 定义' + (line ? '（' + line + '）' : '') + '，请检查语法并一同导入依赖文件')
  }
}

export function describeMethods(registry: FileRegistry): GrpcMethod[] {
  const methods: GrpcMethod[] = []
  for (const service of registry) {
    if (service.kind !== 'service' || service.typeName.startsWith('grpc.reflection.')) continue
    for (const method of service.methods)
      methods.push({
        path: service.typeName + '/' + method.name,
        kind: method.methodKind,
        input: method.input.typeName,
        output: method.output.typeName,
      })
  }
  return methods
}

export function findMethod(registry: FileRegistry, path: string): DescMethod {
  const [service, name] = path.split('/')
  const method = registry.getService(service)?.methods.find((m) => m.name === name)
  if (!method) throw Error('未找到 gRPC 方法，请重新读取服务定义并选择方法')
  return method
}
