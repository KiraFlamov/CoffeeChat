// Тип импорта Vite для самостоятельной проверки пакета без зависимостей web.
declare module '*?worker&inline' {
  const WorkerConstructor: new (options?: { name?: string }) => Worker;
  export default WorkerConstructor;
}
