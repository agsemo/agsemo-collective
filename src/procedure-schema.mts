// Generation grammar constrains syntax while leaving the procedure to the model
const expr={$ref:'#/$defs/expression'},predicate={$ref:'#/$defs/predicate'},step={$ref:'#/$defs/step'};
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
export const procedureSchema={
 ...object({steps:{type:'array',minItems:1,maxItems:100,items:step}}),
 $defs:{
  json:{anyOf:[{type:'null'},{type:'boolean'},{type:'number'},{type:'string'},{type:'array',items:{$ref:'#/$defs/json'}},{type:'object',additionalProperties:{$ref:'#/$defs/json'}}]},
  expression:{anyOf:[object({literal:{$ref:'#/$defs/json'}}),object({ref:{type:'array',minItems:2,prefixItems:[{enum:['input','state','results']}],items:{type:'string'}}}),object({object:{type:'object',additionalProperties:expr}})]},
  predicate:{anyOf:[object({eq:{type:'array',minItems:2,maxItems:2,items:expr}}),object({neq:{type:'array',minItems:2,maxItems:2,items:expr}}),object({exists:expr}),object({all:{type:'array',items:predicate}}),object({any:{type:'array',items:predicate}})]},
  step:{anyOf:[
   object({op:{const:'set'},name:{type:'string'},value:expr}),
   object({op:{const:'call'},operation_id:{const:'inventory.list'},params:object({object:object({cursor:expr})}),save_as:{type:'string'}}),
   object({op:{const:'call'},operation_id:{const:'inventory.filter'},params:object({object:object({rows:expr,category:expr})}),save_as:{type:'string'}}),
   object({op:{const:'append'},name:{type:'string'},value:expr,max_items:{type:'integer',minimum:1,maximum:1000}}),
   object({op:{const:'repeat_until'},max_iterations:{type:'integer',minimum:1,maximum:100},steps:{type:'array',minItems:1,items:step},until:predicate}),
   object({op:{const:'assert'},test:predicate}),
   object({op:{const:'return'},value:expr})
  ]}
 }
};
